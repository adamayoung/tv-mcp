import { z } from 'zod';
import type { Cached } from '../cache.js';
import type { ToolContext } from '../mcp/context.js';
import { parse } from '../tmdb/api.js';
import { TmdbError } from '../tmdb/errors.js';
import { cached, type MediaType, tmdbCalls } from './shared.js';

/**
 * Name -> id resolution for streaming services and genres, from TMDb's cached lookup lists, so
 * the model can say "Prime" or "sci-fi" instead of 9 or 10765. An unknown name is an `invalid`
 * error listing the closest names.
 */

export interface Named {
  id: number;
  name: string;
}

// ---- Lookup lists ----------------------------------------------------------------------------

const ProviderList = z.object({
  results: z
    .array(
      z.object({
        provider_id: z.number().int(),
        provider_name: z.string().max(200),
        display_priority: z.number().optional(),
      }),
    )
    .max(2000),
});

export interface Provider extends Named {
  /** TMDb's display order in the region: lower is more prominent. */
  priority: number;
}

/** The streaming services TMDb knows in a region, in its display order. Cached for a day. */
export async function providerList(
  context: ToolContext,
  type: MediaType,
  region: string,
): Promise<Cached<Provider[]>> {
  return cached(context, 'lookup', `providers:${type}:${region}`, async () => {
    const body = parse(
      ProviderList,
      await context.tmdb.get(`3/watch/providers/${type}`, { watch_region: region }),
    );
    return body.results
      .map((p) => ({
        id: p.provider_id,
        name: p.provider_name.trim(),
        priority: p.display_priority ?? Number.MAX_SAFE_INTEGER,
      }))
      .sort((a, b) => a.priority - b.priority);
  });
}

const GenreList = z.object({
  genres: z.array(z.object({ id: z.number().int(), name: z.string().max(100) })).max(200),
});

/** TMDb's genres for movies or TV. Shared with list_genres, so one cache entry serves both. */
export async function genreList(
  context: ToolContext,
  type: MediaType,
  language: string,
): Promise<Cached<Named[]>> {
  return cached(context, 'lookup', `genres:${type}:${language}`, async () => {
    const body = parse(GenreList, await context.tmdb.get(`3/genre/${type}/list`, { language }));
    return body.genres;
  });
}

// ---- Matching --------------------------------------------------------------------------------

/** Lower case, "+" as "plus", "&" as "and", punctuation dropped, single spaces. */
export function normalise(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/\+/g, ' plus ')
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/**
 * Everyday names TMDb lists differently, tried after the name itself. Keys and values are
 * normalised. TMDb renames services (All 4 is now Channel 4, My5 is 5, Apple TV Plus is Apple
 * TV), so both ways round.
 */
const PROVIDER_ALIASES: Record<string, string | string[]> = {
  prime: 'amazon prime video',
  'amazon prime': 'amazon prime video',
  'prime video': 'amazon prime video',
  'channel 4': 'all 4',
  channel4: ['channel 4', 'all 4'],
  c4: ['channel 4', 'all 4'],
  '4od': ['channel 4', 'all 4'],
  'all 4': 'channel 4',
  all4: ['channel 4', 'all 4'],
  'channel 5': ['5', 'my5'],
  'channel five': ['5', 'my5'],
  five: ['5', 'my5'],
  my5: '5',
  now: 'now tv',
  // Sky Cinema streams as NOW's Cinema membership: TMDb has no "Sky Cinema" of its own.
  'sky cinema': 'now tv cinema',
  'now cinema': 'now tv cinema',
  'apple tv plus': 'apple tv',
  disney: 'disney plus',
  paramount: 'paramount plus',
  iplayer: 'bbc iplayer',
  u: 'uktv play',
  hbo: 'hbo max',
};

const GENRE_ALIASES: Record<MediaType, Record<string, string | string[]>> = {
  movie: {
    'sci fi': 'science fiction',
    scifi: 'science fiction',
    'sci fi and fantasy': 'science fiction',
    'action and adventure': 'action',
    'war and politics': 'war',
    kids: 'family',
  },
  tv: {
    'science fiction': 'sci fi and fantasy',
    'sci fi': 'sci fi and fantasy',
    scifi: 'sci fi and fantasy',
    fantasy: 'sci fi and fantasy',
    action: 'action and adventure',
    adventure: 'action and adventure',
    war: 'war and politics',
    politics: 'war and politics',
    'talk show': 'talk',
  },
};

/**
 * The best match for `query` in `items` (already in preference order): the exact name, then an
 * alias's exact name, then a name whose words start with the query's words in order ("prime"
 * -> "Amazon Prime Video", "itv" -> "ITVX"). An exact name always beats a longer one sharing
 * its prefix ("Channel 4" over "Channel 4 Plus"). A single character must match exactly: as a
 * prefix it would pick an unrelated name ("U" -> "Univer Video").
 */
function bestMatch<T extends Named>(
  query: string,
  items: readonly T[],
  aliases: Record<string, string | string[]>,
): T | undefined {
  const wanted = normalise(query);
  if (wanted === '') return undefined;
  const targets = [wanted, ...[aliases[wanted] ?? []].flat()];
  for (const target of targets) {
    const exact = items.find((item) => normalise(item.name) === target);
    if (exact !== undefined) return exact;
  }
  for (const target of targets) {
    if (target.length === 1) continue;
    const words = target.split(' ');
    const found = items.find((item) => {
      const name = normalise(item.name).split(' ');
      for (let start = 0; start + words.length <= name.length; start += 1) {
        if (words.every((word, i) => (name[start + i] ?? '').startsWith(word))) return true;
      }
      return false;
    });
    if (found !== undefined) return found;
  }
  return undefined;
}

/** The `count` names closest to `query`, for "did you mean" errors. */
export function closest(query: string, names: readonly string[], count = 5): string[] {
  const wanted = normalise(query);
  return [...new Set(names)]
    .map((name) => ({ name, score: similarity(wanted, normalise(name)) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, count)
    .map((entry) => entry.name);
}

/** Dice coefficient over character bigrams, with a bonus when one contains the other. */
function similarity(a: string, b: string): number {
  if (a === '' || b === '') return 0;
  const grams = (text: string) => {
    const padded = ` ${text} `;
    const list: string[] = [];
    for (let i = 0; i < padded.length - 1; i += 1) list.push(padded.slice(i, i + 2));
    return list;
  };
  const left = grams(a);
  const right = new Map<string, number>();
  for (const gram of grams(b)) right.set(gram, (right.get(gram) ?? 0) + 1);
  let shared = 0;
  for (const gram of left) {
    const n = right.get(gram) ?? 0;
    if (n > 0) {
      shared += 1;
      right.set(gram, n - 1);
    }
  }
  const dice = (2 * shared) / (left.length + grams(b).length);
  return dice + (b.includes(a) || a.includes(b) ? 0.5 : 0);
}

/** A whole-number id given as a number or a digit string, else undefined. */
function asId(value: string | number): number | undefined {
  if (typeof value === 'number')
    return Number.isSafeInteger(value) && value > 0 ? value : undefined;
  const text = value.trim();
  return /^\d{1,9}$/.test(text) && Number(text) > 0 ? Number(text) : undefined;
}

// ---- Resolution ------------------------------------------------------------------------------

/**
 * Streaming services by name or id. An id TMDb doesn't list in the region is passed through
 * (named by its id) so a known id always works; an unknown name is an `invalid` error. Type
 * `all` looks in the movie and TV lists together: some services are only in one. `byName` holds
 * the ids that were asked for by name, for callers that treat an explicit id as exact.
 */
export async function resolveProviders(
  context: ToolContext,
  values: readonly (string | number)[],
  type: MediaType | 'all',
  region: string,
): Promise<{ providers: Named[]; byName: ReadonlySet<number>; tmdbCalls: number }> {
  const types: readonly MediaType[] = type === 'all' ? ['movie', 'tv'] : [type];
  const lists = await Promise.all(types.map((t) => providerList(context, t, region)));
  const known = lists.flatMap((list) => list.value).sort((a, b) => a.priority - b.priority);
  const providers: Named[] = [];
  const byName = new Set<number>();
  for (const value of values) {
    // A digit string can be a name: Channel 5's TMDb name is "5" (id 333), not provider 5.
    const named =
      typeof value === 'string'
        ? known.find((p) => p.name.toLowerCase() === value.trim().toLowerCase())
        : undefined;
    const id = asId(value);
    let found: Named | undefined;
    if (named !== undefined) {
      found = named;
    } else if (id !== undefined) {
      found = known.find((p) => p.id === id) ?? { id, name: String(id) };
    } else {
      found = bestMatch(String(value), known, PROVIDER_ALIASES);
      if (found === undefined) {
        const names = closest(
          String(value),
          known.map((p) => p.name),
        );
        throw new TmdbError(
          'invalid',
          `No streaming service called "${String(value)}" in ${region}. Closest: ` +
            `${names.join(', ')}. Use list_providers to see them all.`,
        );
      }
    }
    if (named !== undefined || id === undefined) byName.add(found.id);
    if (!providers.some((p) => p.id === found.id)) {
      providers.push({ id: found.id, name: found.name });
    }
  }
  return { providers, byName, tmdbCalls: tmdbCalls(...lists) };
}

/** Genres by name or id for one media type; movie names map onto TV's combined genres. */
export async function resolveGenres(
  context: ToolContext,
  values: readonly (string | number)[],
  type: MediaType,
  language = context.defaults.language,
): Promise<{ genres: Named[]; tmdbCalls: number }> {
  const list = await genreList(context, type, language);
  const label = type === 'movie' ? 'movie' : 'TV';
  const genres: Named[] = [];
  for (const value of values) {
    const id = asId(value);
    let found: Named | undefined;
    if (id !== undefined) {
      found = list.value.find((g) => g.id === id);
      if (found === undefined) {
        throw new TmdbError(
          'invalid',
          `No ${label} genre with id ${id}. Movie and TV genres differ; use list_genres to ` +
            'see them.',
        );
      }
    } else {
      found = bestMatch(String(value), list.value, GENRE_ALIASES[type]);
      if (found === undefined) {
        const names = closest(
          String(value),
          list.value.map((g) => g.name),
        );
        throw new TmdbError(
          'invalid',
          `No ${label} genre called "${String(value)}". Closest: ${names.join(', ')}. Use ` +
            'list_genres to see them all.',
        );
      }
    }
    if (!genres.some((g) => g.id === found.id)) genres.push({ id: found.id, name: found.name });
  }
  return { genres, tmdbCalls: tmdbCalls(list) };
}
