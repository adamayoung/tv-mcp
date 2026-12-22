import { z } from 'zod';
import type { CacheKind, Cached } from '../cache.js';
import type { ToolContext } from '../mcp/context.js';
import { regionCode } from '../region.js';
import { id, parse } from '../tmdb/api.js';
import { TMDB_WEB_URL } from '../tmdb/urls.js';
import { imagePath, imageUrl, POSTER_URL_SIZE } from './images.js';

export type MediaType = 'movie' | 'tv';

// ---- Shared inputs ---------------------------------------------------------------------------

export const mediaTypeInput = z
  .enum(['movie', 'tv'])
  .describe('movie or tv (a TV series). Search results say which each id is.');

export const tmdbIdInput = z
  .number()
  .int()
  .positive()
  .max(100_000_000)
  .describe('The TMDb id, from search or any other result.');

export const regionInput = z
  .string()
  .regex(/^[A-Za-z]{2}$/)
  .transform(regionCode)
  .optional()
  .describe('Country for streaming availability, ISO 3166-1 (e.g. GB, US). Defaults to GB.');

export const languageInput = z
  .string()
  .regex(/^[a-z]{2}(-[A-Z]{2})?$/)
  .optional()
  .describe('Language for titles and overviews, e.g. en-GB (the default) or fr-FR.');

export const pageInput = z
  .number()
  .int()
  .min(1)
  .max(500)
  .default(1)
  .describe('Results page, from 1. Each page has up to 20 results.');

export const tvRegionInput = z
  .string()
  .min(1)
  .max(64)
  .optional()
  .describe(
    'Sky TV region for live TV channel numbers and regional channels, by name (e.g. "East ' +
      'Midlands HD", "London") or bouquet:subBouquet (e.g. "4101:20"). Defaults to East Midlands HD.',
  );

// ---- Fetching --------------------------------------------------------------------------------

/** Fetch through the shared cache. `key` must include every input that changes the answer. */
export function cached<T>(
  context: ToolContext,
  kind: CacheKind,
  key: string,
  load: () => Promise<T>,
): Promise<Cached<T>> {
  return context.cache.get(kind, key, load);
}

/** Audit detail: how many TMDb calls a set of cached fetches spent. */
export function tmdbCalls(...results: Cached<unknown>[]): number {
  return results.filter((result) => !result.fromCache).length;
}

// ---- Shaping ---------------------------------------------------------------------------------

/** Cut text to `max` characters on a word boundary, with an ellipsis. */
export function trimText(text: string | null | undefined, max = 200): string | undefined {
  const clean = text?.replace(/\s+/g, ' ').trim();
  if (clean === undefined || clean === '') return undefined;
  if (clean.length <= max) return clean;
  const cut = clean.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,.;:]+$/, '')}…`;
}

/** The year from a TMDb date ("2022-02-17"), or undefined for "" or null. */
export function yearOf(date: string | null | undefined): number | undefined {
  const match = /^(\d{4})-/.exec(date ?? '');
  return match?.[1] === undefined ? undefined : Number(match[1]);
}

/** The title's or person's page on themoviedb.org. */
export function tmdbUrl(type: MediaType | 'person', id: number): string {
  return `${TMDB_WEB_URL}${type}/${id}`;
}

/** A TMDb rating rounded to one decimal, or undefined when nobody has voted. */
export function rating(average: number | undefined, votes: number | undefined): number | undefined {
  if (average === undefined || votes === undefined || votes === 0) return undefined;
  return Math.round(average * 10) / 10;
}

/** The fields TMDb list endpoints return for a movie or TV item. */
export const ListItem = z.object({
  id: z.number().int(),
  media_type: z.string().optional(),
  title: z.string().optional(),
  name: z.string().optional(),
  release_date: z.string().nullish(),
  first_air_date: z.string().nullish(),
  overview: z.string().nullish(),
  vote_average: z.number().optional(),
  vote_count: z.number().optional(),
  poster_path: z.string().nullish(),
  backdrop_path: z.string().nullish(),
});
export type ListItem = z.infer<typeof ListItem>;

/** The lean shape every title in every result takes. */
export interface Title {
  id: number;
  type: MediaType;
  title: string;
  year?: number;
  overview?: string;
  rating?: number;
  votes?: number;
  /** Image paths, or null when TMDb has none; any size is `images.base + size + path`. */
  posterPath: string | null;
  backdropPath: string | null;
  /** The poster at w342, ready to use, or null. */
  posterUrl: string | null;
  tmdbUrl: string;
}

/** A title's name and year: `title`/`release_date` for movies, `name`/`first_air_date` for TV. */
export function titleAndYear(
  item: Pick<ListItem, 'title' | 'name' | 'release_date' | 'first_air_date'>,
  type: MediaType,
): { title: string; year?: number } {
  const year = yearOf(type === 'movie' ? item.release_date : item.first_air_date);
  return {
    title: (type === 'movie' ? item.title : item.name) ?? item.title ?? item.name ?? '',
    ...(year === undefined ? {} : { year }),
  };
}

/** A title's image fields. Results that carry them also carry `imagesBlock()` once. */
export function titleImages(
  item: Pick<ListItem, 'poster_path' | 'backdrop_path'>,
): Pick<Title, 'posterPath' | 'backdropPath' | 'posterUrl'> {
  return {
    posterPath: imagePath(item.poster_path),
    backdropPath: imagePath(item.backdrop_path),
    posterUrl: imageUrl(item.poster_path, POSTER_URL_SIZE),
  };
}

/** Shape a TMDb list item. `type` is required unless the item carries `media_type`. */
export function titleSummary(item: ListItem, type: MediaType): Title {
  const overview = trimText(item.overview);
  const score = rating(item.vote_average, item.vote_count);
  return {
    id: item.id,
    type,
    ...titleAndYear(item, type),
    ...(overview === undefined ? {} : { overview }),
    ...(score === undefined ? {} : { rating: score, votes: item.vote_count }),
    ...titleImages(item),
    tmdbUrl: tmdbUrl(type, item.id),
  };
}

/** A movie's or series' basic details (no append_to_response), cached as `details`. */
export function loadBasic(
  context: ToolContext,
  type: MediaType,
  tmdbId: number,
  language: string,
): Promise<Cached<ListItem>> {
  return cached(context, 'details', `basic:${type}:${tmdbId}:${language}`, async () =>
    parse(ListItem, await context.tmdb.get(`3/${type}/${id(tmdbId)}`, { language })),
  );
}

/** A TMDb paged list: `{ page, results, total_pages }`. */
export function paged<T extends z.ZodType>(item: T) {
  return z.object({
    page: z.number().int(),
    results: z.array(item).max(100),
    total_pages: z.number().int(),
    total_results: z.number().int().optional(),
  });
}

/** Freshness of a cached answer, for results. */
export function asOf(result: Cached<unknown>): string {
  return new Date(result.asOf).toISOString();
}
