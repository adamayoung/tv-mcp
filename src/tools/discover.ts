import { z } from 'zod';
import type { Query } from '../tmdb/api.js';
import { id, parse } from '../tmdb/api.js';
import { TmdbError } from '../tmdb/errors.js';
import { JUSTWATCH_ATTRIBUTION } from '../tmdb/urls.js';
import {
  filteredPage,
  filteredResult,
  myServicesInputs,
  serviceSet,
  withTiers,
} from './myServices.js';
import { resolveGenres, resolveProviders } from './resolve.js';
import { jsonResult, READ_ONLY, runTool } from './result.js';
import {
  asOf,
  cached,
  languageInput,
  ListItem,
  loadBasic,
  type MediaType,
  mediaTypeInput,
  pageInput,
  paged,
  regionInput,
  type Title,
  titleSummary,
  tmdbCalls,
  tmdbIdInput,
} from './shared.js';
import type { ToolContext } from '../mcp/context.js';
import { imagesBlock, imageSizes, IMAGES_NOTE } from './images.js';
import type { ToolModule } from './types.js';

const ListPage = paged(ListItem);

/** Subscription, free and ad-funded: what "on" a service means. Rent and buy are opt-in. */
const INCLUDED_MONETIZATION = 'flatrate|free|ads';
const PAID_MONETIZATION = 'rent|buy';
/** Below this, a high average is a handful of fans, not a good title. */
const MIN_VOTES_FOR_RATING = 100;
/** Recommendations with fewer votes than this are left out: too obscure to be worth suggesting. */
const MIN_VOTES_FOR_RECOMMENDATION = 50;

/**
 * A rating pulled towards an average film's (6.5) by 200 phantom votes, so 9.5 from 4 votes
 * doesn't outrank 8.4 from 17,000.
 */
function weightedRating(item: ListItem): number {
  const votes = item.vote_count ?? 0;
  return (votes * (item.vote_average ?? 0) + 200 * 6.5) / (votes + 200);
}

const nameOrId = z.union([z.string().trim().min(1).max(60), z.number().int().positive()]);
const yearInput = z.number().int().min(1870).max(2100).optional();

/** The page's titles; `type` for typed lists, or each item's media_type (people dropped). */
function titles(items: readonly ListItem[], type?: MediaType) {
  return items.flatMap((item) => {
    const kind = type ?? item.media_type;
    return kind === 'movie' || kind === 'tv' ? [titleSummary(item, kind)] : [];
  });
}

function londonDate(now: number): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' }).format(now);
}

export const discoverTools: ToolModule = {
  name: 'discover',
  register(server, context) {
    server.registerTool(
      'browse_provider',
      {
        title: 'Browse a streaming service',
        description:
          'Find titles available on one or more streaming services, optionally by genre, years ' +
          'and rating. Use for "what\'s good on Prime?", "sci-fi on Disney+", "best Netflix ' +
          'films from the 90s" or "free films on iPlayer". Counts subscription, free and ' +
          'ad-funded availability; set include_paid for rent and buy too. Not for where one ' +
          'known title streams: use where_to_watch for that.' +
          IMAGES_NOTE,
        inputSchema: z.object({
          providers: z
            .array(nameOrId)
            .min(1)
            .max(5)
            .describe(
              'Streaming services by name or id, e.g. ["Netflix"], ["Prime", "Disney+"]. A title ' +
                'on any of them counts.',
            ),
          type: mediaTypeInput,
          region: regionInput,
          genres: z
            .array(nameOrId)
            .max(5)
            .optional()
            .describe(
              'Genres by name or id, e.g. ["Science Fiction"]; titles must have all of them. ' +
                'Movie names work for TV too.',
            ),
          year_from: yearInput.describe('Earliest release (or first-air) year, inclusive.'),
          year_to: yearInput.describe('Latest release (or first-air) year, inclusive.'),
          min_rating: z
            .number()
            .min(0)
            .max(10)
            .optional()
            .describe('Lowest TMDb rating out of 10, e.g. 7. Only titles with 100+ votes count.'),
          sort_by: z
            .enum(['popular', 'rating', 'newest', 'title'])
            .default('popular')
            .describe('popular (default), rating (best first, 100+ votes), newest, or title.'),
          include_paid: z
            .boolean()
            .default(false)
            .describe('Also count titles only available to rent or buy on the service.'),
          page: pageInput,
          language: languageInput,
        }),
        annotations: READ_ONLY,
      },
      (args) =>
        runTool(context, 'browse_provider', async () => {
          const { type, sort_by: sortBy, page } = args;
          if (
            args.year_from !== undefined &&
            args.year_to !== undefined &&
            args.year_from > args.year_to
          ) {
            throw new TmdbError('invalid', 'year_from must not be after year_to.');
          }
          const region = args.region ?? context.defaults.region;
          const lang = args.language ?? context.defaults.language;
          const services = await resolveProviders(context, args.providers, type, region);
          const { providers } = services;
          const genreResult =
            args.genres === undefined || args.genres.length === 0
              ? undefined
              : await resolveGenres(context, args.genres, type);

          const dateField = type === 'movie' ? 'primary_release_date' : 'first_air_date';
          const sortField = {
            popular: 'popularity.desc',
            rating: 'vote_average.desc',
            newest: `${dateField}.desc`,
            title: type === 'movie' ? 'title.asc' : 'name.asc',
          }[sortBy];
          let latest = args.year_to === undefined ? undefined : `${args.year_to}-12-31`;
          if (sortBy === 'newest') {
            // Newest first would otherwise lead with announced, unreleased titles.
            const today = londonDate(context.now());
            if (latest === undefined || latest > today) latest = today;
          }
          const ratingFilter = sortBy === 'rating' || args.min_rating !== undefined;
          const query: Query = {
            include_adult: false,
            language: lang,
            page,
            sort_by: sortField,
            watch_region: region,
            with_watch_monetization_types: args.include_paid
              ? `${INCLUDED_MONETIZATION}|${PAID_MONETIZATION}`
              : INCLUDED_MONETIZATION,
            with_watch_providers: [...withTiers(services).keys()].join('|'),
            with_genres: genreResult?.genres.map((g) => g.id).join(','),
            [`${dateField}.gte`]:
              args.year_from === undefined ? undefined : `${args.year_from}-01-01`,
            [`${dateField}.lte`]: latest,
            'vote_average.gte': args.min_rating,
            'vote_count.gte': ratingFilter ? MIN_VOTES_FOR_RATING : undefined,
          };
          const key = Object.entries(query)
            .filter(([, value]) => value !== undefined)
            .map(([name, value]) => `${name}=${String(value)}`)
            .join('&');
          const result = await cached(context, 'list', `discover:${type}:${key}`, async () =>
            parse(ListPage, await context.tmdb.get(`3/discover/${type}`, query)),
          );
          const images = await imageSizes(context);
          const results = titles(result.value.results, type);
          return jsonResult(
            {
              providers: providers.map((p) => p.name),
              type,
              region,
              ...(genreResult === undefined
                ? {}
                : { genres: genreResult.genres.map((g) => g.name) }),
              results,
              page: result.value.page,
              totalPages: result.value.total_pages,
              images: imagesBlock(images.sizes),
              attribution: JUSTWATCH_ATTRIBUTION,
              asOf: asOf(result),
            },
            {
              count: results.length,
              tmdbCalls:
                services.tmdbCalls +
                (genreResult?.tmdbCalls ?? 0) +
                tmdbCalls(result) +
                images.tmdbCalls,
            },
          );
        }),
    );

    server.registerTool(
      'trending',
      {
        title: 'Trending titles',
        description:
          'What movies and series are trending on TMDb today or this week, worldwide. Use for ' +
          '"what\'s popular right now?" or "trending films this week"; set my_services to keep ' +
          "only what is watchable in the UK. For what's popular on one streaming service use " +
          'browse_provider; for live TV use whats_on.' +
          IMAGES_NOTE,
        inputSchema: z.object({
          type: z
            .enum(['all', 'movie', 'tv'])
            .default('all')
            .describe('all (default: movies and series), movie or tv.'),
          window: z.enum(['day', 'week']).default('day').describe('day (default) or week.'),
          ...myServicesInputs,
          page: pageInput,
          language: languageInput,
        }),
        annotations: READ_ONLY,
      },
      (input) =>
        runTool(context, 'trending', async () => {
          const { type, window, page } = input;
          const lang = input.language ?? context.defaults.language;
          const load = (n: number) =>
            cached(
              context,
              'list',
              `trending:${type}:${window}:${lang}:${n}`,
              // The spec lists no page for trending, but TMDb honours it.
              async () =>
                parse(
                  ListPage,
                  await context.tmdb.get(`3/trending/${type}/${window}`, {
                    language: lang,
                    page: n,
                  }),
                ),
            );
          const images = await imageSizes(context);
          const region = context.defaults.region;
          const set = await serviceSet(context, input, type, region);
          if (set !== undefined) {
            const filtered = await filteredPage(context, set, region, page, async (n) => {
              const result = await load(n);
              return {
                titles: titles(result.value.results, type === 'all' ? undefined : type),
                totalPages: result.value.total_pages,
                tmdbCalls: tmdbCalls(result) + (n === page ? images.tmdbCalls : 0),
              };
            });
            return filteredResult(
              { type, window, images: imagesBlock(images.sizes) },
              set,
              page,
              filtered,
            );
          }
          const result = await load(page);
          const results = titles(result.value.results, type === 'all' ? undefined : type);
          return jsonResult(
            {
              type,
              window,
              results,
              page: result.value.page,
              totalPages: result.value.total_pages,
              images: imagesBlock(images.sizes),
              asOf: asOf(result),
            },
            { count: results.length, tmdbCalls: tmdbCalls(result) + images.tmdbCalls },
          );
        }),
    );

    server.registerTool(
      'recommendations',
      {
        title: 'Titles like this one',
        description:
          'Movies or series like a given one: TMDb recommendations blended with similar titles, ' +
          'best rated first (titles in both lists lead; obscure ones are left out). Use for ' +
          '"something like Severance" or "films like Arrival". Get the id from search first.' +
          IMAGES_NOTE,
        inputSchema: z.object({
          id: tmdbIdInput,
          type: mediaTypeInput,
          ...myServicesInputs,
          page: pageInput,
          language: languageInput,
        }),
        annotations: READ_ONLY,
      },
      (input) =>
        runTool(context, 'recommendations', async () => {
          const { id: tmdbId, type, page } = input;
          const lang = input.language ?? context.defaults.language;
          const path = `3/${type}/${id(tmdbId)}`;
          const basis = await loadBasic(context, type, tmdbId, lang);
          const images = await imageSizes(context);
          const based = titleSummary(basis.value, type);
          const basedOn = {
            id: based.id,
            type,
            title: based.title,
            ...(based.year === undefined ? {} : { year: based.year }),
          };
          const region = context.defaults.region;
          const set = await serviceSet(context, input, type, region);
          if (set !== undefined) {
            const filtered = await filteredPage(context, set, region, page, (n) =>
              recommendationPage(context, path, tmdbId, type, lang, n),
            );
            return filteredResult({ basedOn, images: imagesBlock(images.sizes) }, set, page, {
              ...filtered,
              tmdbCalls: filtered.tmdbCalls + tmdbCalls(basis) + images.tmdbCalls,
            });
          }
          const result = await recommendationPage(context, path, tmdbId, type, lang, page);
          return jsonResult(
            {
              basedOn,
              results: result.titles,
              page,
              totalPages: result.totalPages,
              images: imagesBlock(images.sizes),
              asOf: result.asOf,
            },
            {
              count: result.titles.length,
              tmdbCalls: result.tmdbCalls + tmdbCalls(basis) + images.tmdbCalls,
            },
          );
        }),
    );
  },
};

/** One page of recommendations: /recommendations and /similar blended, best first. */
async function recommendationPage(
  context: ToolContext,
  path: string,
  tmdbId: number,
  type: MediaType,
  lang: string,
  page: number,
): Promise<{ titles: Title[]; totalPages: number; tmdbCalls: number; asOf: string }> {
  const [result, similar] = await Promise.all([
    cached(context, 'list', `recommendations:${type}:${tmdbId}:${lang}:${page}`, async () =>
      parse(ListPage, await context.tmdb.get(`${path}/recommendations`, { language: lang, page })),
    ),
    cached(context, 'list', `similar:${type}:${tmdbId}:${lang}:${page}`, async () =>
      parse(ListPage, await context.tmdb.get(`${path}/similar`, { language: lang, page })),
    ),
  ]);
  const recommended = new Set(result.value.results.map((item) => item.id));
  const merged = new Map<number, { item: ListItem; score: number }>();
  for (const item of [...result.value.results, ...similar.value.results]) {
    if (item.id === tmdbId || merged.has(item.id)) continue;
    if ((item.vote_count ?? 0) < MIN_VOTES_FOR_RECOMMENDATION) continue;
    const inBoth = recommended.has(item.id) && similar.value.results.some((s) => s.id === item.id);
    merged.set(item.id, { item, score: weightedRating(item) + (inBoth ? 10 : 0) });
  }
  return {
    titles: titles(
      [...merged.values()].sort((a, b) => b.score - a.score).map((entry) => entry.item),
      type,
    ),
    totalPages: Math.max(result.value.total_pages, similar.value.total_pages),
    tmdbCalls: tmdbCalls(result, similar),
    asOf: asOf(result),
  };
}
