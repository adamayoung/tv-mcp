import { EpgError } from './types.js';
import { normalise } from './slim.js';

/**
 * TMDb's movie and TV genre ids (stable for years). The EPG tags programmes with names from
 * both lists, so a filter accepts either list's names or ids.
 */
const GENRES: Record<number, string> = {
  28: 'Action',
  12: 'Adventure',
  16: 'Animation',
  35: 'Comedy',
  80: 'Crime',
  99: 'Documentary',
  18: 'Drama',
  10751: 'Family',
  14: 'Fantasy',
  36: 'History',
  27: 'Horror',
  10402: 'Music',
  9648: 'Mystery',
  10749: 'Romance',
  878: 'Science Fiction',
  10770: 'TV Movie',
  53: 'Thriller',
  10752: 'War',
  37: 'Western',
  10759: 'Action & Adventure',
  10762: 'Kids',
  10763: 'News',
  10764: 'Reality',
  10765: 'Sci-Fi & Fantasy',
  10766: 'Soap',
  10767: 'Talk',
  10768: 'War & Politics',
};

/** Movie names and their TV counterparts, both ways: "Science Fiction" finds "Sci-Fi & Fantasy". */
const ALIASES: Record<string, string[]> = {
  'science fiction': ['sci fi and fantasy'],
  'sci fi': ['science fiction', 'sci fi and fantasy'],
  'sci fi and fantasy': ['science fiction', 'fantasy'],
  fantasy: ['sci fi and fantasy'],
  action: ['action and adventure'],
  adventure: ['action and adventure'],
  'action and adventure': ['action', 'adventure'],
  war: ['war and politics'],
  'war and politics': ['war'],
  children: ['kids'],
};

/** GB certificates that rule a programme out for children. */
const NOT_FOR_KIDS = new Set(['12', '12A', '15', '18', 'R18']);

/**
 * Children's programmes that aren't tagged Kids: family ones, and cartoons. TMDb tags The
 * Simpsons and South Park just as it tags children's cartoons (Animation, Comedy), so a cartoon
 * comedy needs a U or PG. That leaves out a few real children's shows with no certificate
 * (Clarence), which beats listing adult ones as Kids.
 */
function suitsKids(genres: readonly string[], certification: string | undefined): boolean {
  if (certification !== undefined && NOT_FOR_KIDS.has(certification)) return false;
  if (genres.includes('family')) return true;
  return (
    genres.includes('animation') && (certification !== undefined || !genres.includes('comedy'))
  );
}

const KNOWN = new Set(Object.values(GENRES).map(normalise));

/**
 * A predicate over a programme's genres (and GB certificate, which Kids goes by) for the
 * requested names or ids. Unknown genres are an `invalid` error listing the known names.
 */
export function genreFilter(
  requested: readonly (string | number)[],
): (genres: readonly string[] | undefined, certification?: string) => boolean {
  const wanted = new Set<string>();
  for (const entry of requested) {
    const name =
      typeof entry === 'number' || /^\d+$/.test(entry) ? GENRES[Number(entry)] : String(entry);
    const key = name === undefined ? undefined : normalise(name);
    if (key === undefined || (!KNOWN.has(key) && ALIASES[key] === undefined)) {
      throw new EpgError(
        'invalid',
        `Unknown genre "${String(entry).slice(0, 40)}". Genres: ${[...new Set(Object.values(GENRES))].join(', ')}.`,
      );
    }
    wanted.add(key);
    for (const alias of ALIASES[key] ?? []) wanted.add(alias);
  }
  return (genres, certification) => {
    const tags = (genres ?? []).map(normalise);
    return (
      tags.some((tag) => wanted.has(tag)) || (wanted.has('kids') && suitsKids(tags, certification))
    );
  };
}
