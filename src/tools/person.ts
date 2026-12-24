import { z } from 'zod';
import { id, parse } from '../tmdb/api.js';
import { jsonResult, READ_ONLY, runTool } from './result.js';
import {
  asOf,
  cached,
  languageInput,
  ListItem,
  type MediaType,
  type Title,
  titleAndYear,
  titleImages,
  titleSummary,
  tmdbCalls,
  tmdbIdInput,
  tmdbUrl,
  trimText,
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

const Credit = ListItem.extend({
  media_type: z.string(),
  genre_ids: z.array(z.number().int()).max(50).optional(),
  character: z.string().nullish(),
  job: z.string().nullish(),
  department: z.string().nullish(),
  /** TV credits only: how many episodes they are in. */
  episode_count: z.number().nullish(),
});
type Credit = z.infer<typeof Credit>;

const Person = z.object({
  id: z.number().int(),
  name: z.string(),
  known_for_department: z.string().nullish(),
  birthday: z.string().nullish(),
  deathday: z.string().nullish(),
  place_of_birth: z.string().nullish(),
  biography: z.string().nullish(),
  profile_path: z.string().nullish(),
  combined_credits: z.object({
    cast: z.array(Credit).max(5000),
    crew: z.array(Credit).max(5000),
  }),
});

/** TMDb's Talk and News TV genres, where most credits are appearances as themselves. */
const SELF_GENRES = new Set([10767, 10763]);
/** Episodes that make a "Self" credit in those genres their own show, not an interview or two. */
const OWN_SHOW_EPISODES = 10;
/** The same for a credited host or presenter: fewer, but more than a turn as guest host. */
const HOSTED_EPISODES = 4;
const KNOWN_FOR = 5;
const FILMOGRAPHY = 20;
const BIO_CHARS = 600;

interface FilmographyEntry {
  id: number;
  type: MediaType;
  title: string;
  year?: number;
  role?: string;
  posterPath: string | null;
  backdropPath: string | null;
  posterUrl: string | null;
}

interface Work {
  item: Credit;
  type: MediaType;
  roles: string[];
  votes: number;
}

/**
 * An appearance as themselves on someone else's talk show or the news, not work they're known
 * for. Presenters and newsreaders are "Self" too ("Self - Host"), so the episode count tells
 * their own show from an interview. Characters and crew jobs are always work.
 */
function isGuestSpot(credit: Credit): boolean {
  if (!(credit.genre_ids ?? []).some((genre) => SELF_GENRES.has(genre))) return false;
  if ((credit.job ?? '') !== '') return false;
  const role = (credit.character ?? '').toLowerCase();
  if (/\bguest\b/.test(role)) return true;
  const hosts = /host|present|anchor/.test(role);
  if (role !== '' && !hosts && !/sel(f|ves)\b/.test(role)) return false;
  return (credit.episode_count ?? 0) < (hosts ? HOSTED_EPISODES : OWN_SHOW_EPISODES);
}

/** Merge a person's credits by title (an actor-producer's two credits make one line). */
function works(credits: readonly Credit[]): Work[] {
  const byTitle = new Map<string, Work>();
  for (const credit of credits) {
    const type = credit.media_type;
    if (type !== 'movie' && type !== 'tv') continue;
    if (isGuestSpot(credit)) continue;
    const key = `${type}:${credit.id}`;
    const work = byTitle.get(key) ?? { item: credit, type, roles: [], votes: 0 };
    const role = (credit.character ?? credit.job ?? '').trim();
    if (role !== '' && !work.roles.includes(role)) work.roles.push(role);
    work.votes = Math.max(work.votes, credit.vote_count ?? 0);
    byTitle.set(key, work);
  }
  return [...byTitle.values()].sort((a, b) => b.votes - a.votes);
}

function isoDate(date: string | null | undefined): string | undefined {
  return date !== null && date !== undefined && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : undefined;
}

export const personTools: ToolModule = {
  name: 'person',
  register(server, context) {
    server.registerTool(
      'person',
      {
        title: 'Person',
        description:
          "An actor's or film-maker's short bio, what they're best known for and their most " +
          'notable work (top 20 by TMDb votes, with role). Use for "what has Florence Pugh been ' +
          'in?" or "who is Denis Villeneuve?". Get the id from search with type person first.' +
          IMAGES_NOTE,
        inputSchema: z.object({ id: tmdbIdInput, language: languageInput }),
        annotations: READ_ONLY,
      },
      ({ id: personId, language }) =>
        runTool(context, 'person', async () => {
          const lang = language ?? context.defaults.language;
          const result = await cached(context, 'details', `person:${personId}:${lang}`, async () =>
            parse(
              Person,
              await context.tmdb.get(`3/person/${id(personId)}`, {
                append_to_response: 'combined_credits',
                language: lang,
              }),
            ),
          );
          const person = result.value;
          const images = await imageSizes(context);
          const department = person.known_for_department ?? undefined;
          const credits = person.combined_credits;
          // Known for: their main department's work (acting roles for an actor, and so on).
          const main =
            department === undefined || department === 'Acting'
              ? credits.cast
              : credits.crew.filter((c) => c.department === department);
          const knownFor: Title[] = works(main.length > 0 ? main : credits.cast)
            .slice(0, KNOWN_FOR)
            .map((work) => titleSummary(work.item, work.type));
          const filmography: FilmographyEntry[] = works([...credits.cast, ...credits.crew])
            .slice(0, FILMOGRAPHY)
            .map((work) => ({
              id: work.item.id,
              type: work.type,
              ...titleAndYear(work.item, work.type),
              ...(work.roles.length === 0 ? {} : { role: work.roles.join('; ') }),
              ...titleImages(work.item),
            }));
          const born = isoDate(person.birthday);
          const died = isoDate(person.deathday);
          const place = person.place_of_birth?.trim();
          const bio = trimText(person.biography, BIO_CHARS);
          return jsonResult(
            {
              id: person.id,
              name: person.name,
              ...(department === undefined ? {} : { knownForDepartment: department }),
              ...(born === undefined ? {} : { born }),
              ...(died === undefined ? {} : { died }),
              ...(place === undefined || place === '' ? {} : { placeOfBirth: place }),
              ...(bio === undefined ? {} : { bio }),
              profilePath: imagePath(person.profile_path),
              profileUrl: imageUrl(person.profile_path, PROFILE_URL_SIZE),
              knownFor,
              filmography,
              images: imagesBlock(images.sizes),
              tmdbUrl: tmdbUrl('person', person.id),
              asOf: asOf(result),
            },
            { count: filmography.length, tmdbCalls: tmdbCalls(result) + images.tmdbCalls },
          );
        }),
    );
  },
};
