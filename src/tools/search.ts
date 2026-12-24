import { z } from 'zod';
import { parse } from '../tmdb/api.js';
import { filteredPage, filteredResult, myServicesInputs, serviceSet } from './myServices.js';
import { jsonResult, READ_ONLY, runTool } from './result.js';
import {
  asOf,
  cached,
  languageInput,
  ListItem,
  pageInput,
  paged,
  type Title,
  titleSummary,
  tmdbCalls,
  tmdbUrl,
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

/** A search/multi or search/person item: a movie, a series or a person. */
const SearchItem = ListItem.extend({
  profile_path: z.string().nullish(),
  known_for_department: z.string().nullish(),
  known_for: z
    .array(z.object({ title: z.string().optional(), name: z.string().optional() }))
    .max(20)
    .optional(),
});
type SearchItem = z.infer<typeof SearchItem>;

const SearchPage = paged(SearchItem);

/** A person in search results. */
export interface PersonSummary {
  id: number;
  type: 'person';
  name: string;
  knownForDepartment?: string;
  knownFor: string[];
  /** Profile photo path, or null; any size is `images.base + size + path`. */
  profilePath: string | null;
  /** The profile photo at w185, ready to use, or null. */
  profileUrl: string | null;
  tmdbUrl: string;
}

function personSummary(item: SearchItem): PersonSummary {
  const department = item.known_for_department ?? undefined;
  return {
    id: item.id,
    type: 'person',
    name: item.name ?? item.title ?? '',
    ...(department === undefined || department === '' ? {} : { knownForDepartment: department }),
    knownFor: (item.known_for ?? [])
      .map((work) => work.title ?? work.name ?? '')
      .filter((title) => title !== '')
      .slice(0, 3),
    profilePath: imagePath(item.profile_path),
    profileUrl: imageUrl(item.profile_path, PROFILE_URL_SIZE),
    tmdbUrl: tmdbUrl('person', item.id),
  };
}

const MULTI_YEAR_NOTE =
  'TMDb cannot filter an all-types search by year, so this page was filtered by year after the ' +
  'fact and people were left out; other matches may be on other pages. Search with type movie ' +
  'or tv for an exact year filter.';

export const searchTools: ToolModule = {
  name: 'search',
  register(server, context) {
    server.registerTool(
      'search',
      {
        title: 'Search movies, TV and people',
        description:
          'Find movies, TV series and people by name, to get the TMDb id every other tool ' +
          'takes. Use first for "where can I watch Severance?" (then where_to_watch), "tell ' +
          'me about Dune" (then title_details) or "what has Florence Pugh been in?" (then ' +
          'person). Set type to narrow the search, and year to pick between remakes. Set ' +
          'my_services to keep only the titles found that are watchable in the UK (people are ' +
          'left out). It matches titles by name, not by who is in them: for "what can I watch ' +
          'with Tom Hanks in it?" use person with my_services.' +
          IMAGES_NOTE,
        inputSchema: z.object({
          query: z.string().trim().min(1).max(200).describe('What to search for, e.g. "dune".'),
          type: z
            .enum(['all', 'movie', 'tv', 'person'])
            .default('all')
            .describe('What to search: all (default), movie, tv (series) or person.'),
          year: z
            .number()
            .int()
            .min(1870)
            .max(2100)
            .optional()
            .describe('Release year (movies) or first-air year (series). Ignored for people.'),
          ...myServicesInputs,
          page: pageInput,
          language: languageInput,
        }),
        annotations: READ_ONLY,
      },
      (input) =>
        runTool(context, 'search', async () => {
          const { query, type, year, page } = input;
          const lang = input.language ?? context.defaults.language;
          const endpoint = type === 'all' ? 'multi' : type;
          const load = (n: number) =>
            cached(
              context,
              'search',
              `${endpoint}:${lang}:${n}:${type === 'movie' || type === 'tv' ? (year ?? '') : ''}:${query.toLowerCase()}`,
              async () =>
                parse(
                  SearchPage,
                  await context.tmdb.get(`3/search/${endpoint}`, {
                    query,
                    include_adult: false,
                    language: lang,
                    page: n,
                    primary_release_year: type === 'movie' ? year : undefined,
                    first_air_date_year: type === 'tv' ? year : undefined,
                  }),
                ),
            );
          const images = await imageSizes(context);
          const region = context.defaults.region;
          const set =
            type === 'person' ? undefined : await serviceSet(context, input, type, region);
          if (set !== undefined) {
            const filtered = await filteredPage(context, set, region, page, async (n) => {
              const result = await load(n);
              const found: Title[] = [];
              for (const item of result.value.results) {
                const kind = type === 'all' ? item.media_type : type;
                if (kind !== 'movie' && kind !== 'tv') continue;
                const title = titleSummary(item, kind);
                if (year !== undefined && title.year !== year) continue;
                found.push(title);
              }
              return {
                titles: found,
                totalPages: result.value.total_pages,
                tmdbCalls: tmdbCalls(result) + (n === page ? images.tmdbCalls : 0),
              };
            });
            return filteredResult({ type, images: imagesBlock(images.sizes) }, set, page, filtered);
          }
          const result = await load(page);

          const results: (Title | PersonSummary)[] = [];
          for (const item of result.value.results) {
            const kind = type === 'all' ? item.media_type : type;
            if (kind === 'person') {
              if (type === 'all' && year !== undefined) continue;
              results.push(personSummary(item));
            } else if (kind === 'movie' || kind === 'tv') {
              const title = titleSummary(item, kind);
              if (type === 'all' && year !== undefined && title.year !== year) continue;
              results.push(title);
            }
          }
          const note = type === 'all' && year !== undefined ? MULTI_YEAR_NOTE : undefined;
          return jsonResult(
            {
              type,
              results,
              page: result.value.page,
              totalPages: result.value.total_pages,
              images: imagesBlock(images.sizes),
              ...(note === undefined ? {} : { note }),
              asOf: asOf(result),
            },
            { count: results.length, tmdbCalls: tmdbCalls(result) + images.tmdbCalls },
          );
        }),
    );
  },
};
