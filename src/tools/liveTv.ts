import { z } from 'zod';
import {
  isClockTime,
  isoDate,
  londonMidnight,
  nextDate,
  parseDay,
  parseWhen,
  startsWithWeekday,
} from '../epg/clock.js';
import { genreFilter } from '../epg/genres.js';
import { normalise, type Programme } from '../epg/slim.js';
import { isLiveTvSource } from '../epg/store.js';
import { type Airing, EpgError } from '../epg/types.js';
import type { EpgView, Region, RegionChannel } from '../epg/view.js';
import { isFreeToAir } from '../epg/freeToAir.js';
import { channelMatches } from '../epg/view.js';
import type { ToolContext } from '../mcp/context.js';
import { londonIso } from '../time.js';
import { jsonResult, READ_ONLY, runTool } from './result.js';
import {
  DEFAULT_IMAGE_SIZES,
  type ImagesBlock,
  imagesBlock,
  imageSizes,
  IMAGES_NOTE,
} from './images.js';
import { isTmdbError } from '../tmdb/errors.js';
import { loadBasic, mediaTypeInput, type Title, titleImages, tvRegionInput } from './shared.js';
import type { ToolModule } from './types.js';

const HOUR = 3_600_000;
const DAY_SECONDS = 86_400;

const channelTypeInput = z
  .enum(['tv', 'radio'])
  .default('tv')
  .describe('tv (the default) or radio. Radio numbers look like "0101".');

/** The full EPG store, or "unavailable" when the server runs without one. */
async function storeView(context: ToolContext): Promise<EpgView> {
  if (!isLiveTvSource(context.epg)) {
    throw new EpgError('unavailable', 'Live TV data is unavailable');
  }
  return context.epg.view();
}

/** The EPG and the region asked for (or the server's default region). */
async function liveView(
  context: ToolContext,
  tvRegion: string | undefined,
): Promise<{ view: EpgView; region: Region }> {
  const view = await storeView(context);
  const fallback = isLiveTvSource(context.epg) ? context.epg.defaultTvRegion : '';
  return { view, region: view.region(tvRegion ?? fallback) };
}

/** "The guide covers Wed 9 Dec to Tue 15 Dec": the error for a time outside the data. */
function coverage(view: EpgView): { from: number; to: number; text: string } {
  const first = view.dates[0] ?? '';
  const last = view.dates[view.dates.length - 1] ?? '';
  return {
    from: londonMidnight(first),
    to: londonMidnight(nextDate(last)),
    text: `The TV guide covers ${isoDate(first)} to ${isoDate(last)} (UK time).`,
  };
}

/** Shared tail of every live-TV result. */
function freshness(view: EpgView): { asOf: string; stale?: true; note?: string } {
  return view.stale
    ? {
        asOf: view.asOf,
        stale: true,
        note: 'The TV guide could not be refreshed; this is the last copy loaded.',
      }
    : { asOf: view.asOf };
}

/**
 * Airings on a default page of whats_on and channel_schedule. An airing with its title's images
 * is about 560 bytes, so 15 stay under the 10 KB page budget even when every one is matched.
 */
const GRID_PAGE = 15;
/** find_on_tv's default: its airings always carry a description, about 760 bytes each. */
const FOUND_PAGE = 12;

function pageOf<T>(items: T[], limit: number, page: number) {
  const totalPages = Math.max(1, Math.ceil(items.length / limit));
  return {
    items: items.slice((page - 1) * limit, page * limit),
    page,
    totalPages,
    total: items.length,
  };
}

/** At most this many TMDb lookups at once when adding images to airings. */
const IMAGE_LOOKUPS_AT_ONCE = 6;
/** Longest an answer waits for images. */
const IMAGES_WAIT_MS = 4_000;

type TitleImages = Pick<Title, 'posterPath' | 'backdropPath' | 'posterUrl'>;

/**
 * Add each matched title's TMDb poster and backdrop to its airings. The guide carries TMDb ids
 * but no TMDb images, so each distinct title is looked up (cached as details, so repeats are
 * free). Best effort: a title TMDb can't answer for just has no image fields. If TMDb is failing
 * (anything but "no such title") or slow, the lookups stop and live TV answers with what it has.
 */
async function withImages<T extends Airing>(
  context: ToolContext,
  airings: readonly T[],
): Promise<{ airings: (T & Partial<TitleImages>)[]; images: ImagesBlock; tmdbCalls: number }> {
  let sizes = DEFAULT_IMAGE_SIZES;
  let calls = 0;
  /** Lookups TMDb hasn't answered yet; still running (and cached when they land) if we give up. */
  let waiting = 0;
  let stopped = false;
  const wanted = new Map<string, { id: number; type: 'movie' | 'tv' }>();
  for (const airing of airings) {
    if (airing.tmdb !== undefined) wanted.set(`${airing.tmdb.type}:${airing.tmdb.id}`, airing.tmdb);
  }
  const found = new Map<string, TitleImages>();
  const queue = [...wanted.entries()];
  const worker = async () => {
    while (!stopped) {
      const next = queue.shift();
      if (next === undefined) return;
      const [key, tmdb] = next;
      waiting += 1;
      try {
        const result = await loadBasic(context, tmdb.type, tmdb.id, context.defaults.language);
        if (!result.fromCache) calls += 1;
        found.set(key, titleImages(result.value));
      } catch (error) {
        if (!isTmdbError(error)) throw error;
        calls += 1;
        if (error.kind !== 'not_found' && error.kind !== 'invalid') stopped = true;
      } finally {
        waiting -= 1;
      }
    }
  };
  const load = async () => {
    waiting += 1;
    const result = await imageSizes(context).finally(() => (waiting -= 1));
    sizes = result.sizes;
    calls += result.tmdbCalls;
    await Promise.all(Array.from({ length: IMAGE_LOOKUPS_AT_ONCE }, worker));
  };
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, IMAGES_WAIT_MS);
  });
  try {
    await Promise.race([load(), timeout]);
  } finally {
    stopped = true;
    clearTimeout(timer);
  }
  return {
    airings: airings.map((airing) => {
      const images =
        airing.tmdb === undefined ? undefined : found.get(`${airing.tmdb.type}:${airing.tmdb.id}`);
      return images === undefined ? airing : { ...airing, ...images };
    }),
    images: imagesBlock(sizes),
    tmdbCalls: calls + waiting,
  };
}

function isFilm(p: Programme): boolean {
  return p.tmdb?.type === 'movie';
}

function isEpisode(p: Programme): boolean {
  return p.tmdb?.type === 'tv' || p.episode !== undefined;
}

/** Whole words of `query` start the title, or a title Sky cut short starts the query. */
function titleMatches(programme: Programme, query: string): boolean {
  const title = normalise(programme.title);
  if (title === query || title.startsWith(`${query} `)) return true;
  return programme.truncated === true && title.length >= 4 && query.startsWith(title);
}

export const liveTvTools: ToolModule = {
  name: 'liveTv',
  register(server, context) {
    server.registerTool(
      'whats_on',
      {
        title: "What's on TV",
        description:
          "What's on UK TV now or at a time, from the Sky guide (next 7 days, UK time). Use for " +
          '"what\'s on TV tonight?", "what\'s on at 9?", "any films on this evening?", ' +
          '"what\'s on BBC One now?". Without `until`: what is airing at `at` on each channel, ' +
          'with what is next. With `until`: everything starting in that window, soonest first ' +
          '(e.g. at "18:00", until "23:59", kind "film" for films this evening). For one ' +
          "channel's whole day use channel_schedule; for when one title is on use find_on_tv." +
          IMAGES_NOTE,
        inputSchema: z.object({
          at: z
            .string()
            .max(40)
            .optional()
            .describe(
              'When: "now" (the default), a UK clock time today ("21:00", "9pm", "noon"), a day ' +
                'with or without a time or part of the day ("tomorrow 9pm", "friday 20:00", ' +
                '"saturday evening", "boxing day 8pm", "25 december 15:00"), "tonight" or "this ' +
                'evening" (from 18:00, or now if later), or an ISO date-time ("2026-12-12T20:00", ' +
                'UK time without an offset).',
            ),
          until: z
            .string()
            .max(40)
            .optional()
            .describe(
              'End of a window (same formats; a clock time earlier than `at`, or "midnight", ' +
                'is the next day). At most 24 hours after `at`.',
            ),
          channels: z
            .array(z.string().min(1).max(64))
            .max(20)
            .optional()
            .describe('Only these channels, by name ("BBC One", "Film4") or number ("101").'),
          tv_region: tvRegionInput,
          genres: z
            .array(z.union([z.string().min(1).max(40), z.number().int().positive()]))
            .max(5)
            .optional()
            .describe(
              'Only programmes with any of these TMDb genres, by name ("Comedy", "Science ' +
                'Fiction") or id. Movie and TV genre names both work.',
            ),
          kind: z
            .enum(['any', 'film', 'episode'])
            .default('any')
            .describe('film: only films; episode: only episodes of series; any (the default).'),
          type: channelTypeInput,
          free_to_air: z
            .boolean()
            .default(false)
            .describe('true: only UK free-to-air (Freeview) channels, for viewers without Sky.'),
          details: z
            .boolean()
            .default(false)
            .describe("true: include each programme's description (bigger results)."),
          limit: z
            .number()
            .int()
            .min(1)
            .max(100)
            .default(GRID_PAGE)
            .describe(`Airings per page (default ${GRID_PAGE}).`),
          page: z.number().int().min(1).max(50).default(1).describe('Results page, from 1.'),
        }),
        annotations: READ_ONLY,
      },
      (input) =>
        runTool(context, 'whats_on', async () => {
          const { view, region } = await liveView(context, input.tv_region);
          const now = context.now();
          const at = parseWhen(input.at ?? 'now', now);
          if (at === undefined) {
            throw new EpgError(
              'invalid',
              '`at` must be "now", a clock time such as "21:00" or "9pm", a day with a time ' +
                'such as "tomorrow 9pm" or "friday 20:00", or an ISO date-time.',
            );
          }
          const range = coverage(view);
          if (at < range.from || at >= range.to) throw new EpgError('invalid', range.text);

          let until: number | undefined;
          if (input.until !== undefined) {
            // A bare clock time is on `at`'s day, or the next one ("22:00" to "02:00"). A day
            // word is relative to now, like `at`: "tomorrow 18:00" to "tomorrow 23:00". A weekday
            // is the first one from `at`: on a Saturday, "friday 20:00" to "saturday 01:00".
            if (isClockTime(input.until)) {
              until = parseWhen(input.until, at);
              if (until !== undefined && until <= at) {
                until = parseWhen(input.until, at + 24 * HOUR);
              }
            } else {
              until = parseWhen(input.until, startsWithWeekday(input.until) ? at : now);
            }
            if (until === undefined || until <= at || until - at > 24 * HOUR) {
              throw new EpgError(
                'invalid',
                '`until` must be a time after `at` and at most 24 hours later, such as "23:59".',
              );
            }
          }

          // An empty list means no filter, the same as leaving it out.
          const named = input.channels?.length ? input.channels : undefined;
          const genres = input.genres?.length ? input.genres : undefined;
          const channels: RegionChannel[] = (
            named === undefined
              ? view.channels(region).filter((c) => c.type === input.type)
              : [
                  ...new Map(
                    named.map((c) => view.channel(region, c)).map((c) => [c.sid, c]),
                  ).values(),
                ]
          ).filter((c) => !input.free_to_air || isFreeToAir(c.name));
          const inGenres = genres === undefined ? () => true : genreFilter(genres);
          const wanted = (p: Programme) =>
            (input.kind === 'any' || (input.kind === 'film' ? isFilm(p) : isEpisode(p))) &&
            inGenres(p.genres, p.certification);

          const atSeconds = Math.floor(at / 1000);
          type Row = Airing & { next?: { title: string; start: string } };
          const rows: Row[] = [];
          if (until === undefined) {
            for (const channel of channels) {
              const { now: current, next } = view.onAt(channel.sid, atSeconds);
              if (current === undefined || !wanted(current)) continue;
              rows.push({
                ...view.airing(current, channel, input.details),
                ...(next === undefined
                  ? {}
                  : { next: { title: next.title, start: londonIso(next.start * 1000) } }),
              });
            }
          } else {
            const untilSeconds = Math.floor(until / 1000);
            const found: { programme: Programme; channel: RegionChannel }[] = [];
            for (const channel of channels) {
              for (const programme of view.schedule(channel.sid)) {
                if (
                  programme.start >= atSeconds &&
                  programme.start < untilSeconds &&
                  wanted(programme)
                ) {
                  found.push({ programme, channel });
                }
              }
            }
            found.sort(
              (a, b) =>
                a.programme.start - b.programme.start ||
                channels.indexOf(a.channel) - channels.indexOf(b.channel),
            );
            rows.push(
              ...found.map(({ programme, channel }) =>
                view.airing(programme, channel, input.details),
              ),
            );
          }

          // A region carries other regions' variants too (BBC One Lon HD 951, BBC Two Wal HD
          // 968), showing the same programme: list it once, on the lowest number, which comes
          // first. Channels asked for by name are all answered. Same rule as tvAirings.
          const seen = new Set<string>();
          const shown =
            named !== undefined
              ? rows
              : rows.filter((row) => {
                  const key = `${row.start}|${normalise(row.title)}`;
                  if (seen.has(key)) return false;
                  seen.add(key);
                  return true;
                });
          const paged = pageOf(shown, input.limit, input.page);
          const pictured = await withImages(context, paged.items);
          return jsonResult(
            {
              at: londonIso(at),
              ...(until === undefined ? {} : { until: londonIso(until) }),
              region: region.name,
              airings: pictured.airings,
              page: paged.page,
              totalPages: paged.totalPages,
              total: paged.total,
              images: pictured.images,
              ...freshness(view),
            },
            {
              count: paged.items.length,
              total: paged.total,
              window: until !== undefined,
              tmdbCalls: pictured.tmdbCalls,
            },
          );
        }),
    );

    server.registerTool(
      'channel_schedule',
      {
        title: 'Channel schedule',
        description:
          "One channel's TV guide for a day (UK time), from the Sky guide. Use for \"what's on " +
          'BBC Two tonight?" (date "tonight"), "Film4 schedule tomorrow". Channels go by name ("BBC One", ' +
          '"Channel 4") or number ("101"); use list_channels to see them. For every channel at ' +
          'once use whats_on.' +
          IMAGES_NOTE,
        inputSchema: z.object({
          channel: z
            .string()
            .min(1)
            .max(64)
            .describe(
              'Channel name ("BBC One", "Film4", "Radio 4") or number ("101", radio "0101").',
            ),
          date: z
            .string()
            .max(40)
            .optional()
            .describe(
              'Day: "today" (the default), "tomorrow", a weekday ("friday"), a date ("25 ' +
                'december", "boxing day", yyyy-MM-dd). The list starts at midnight, or at a time ' +
                'given with the day in any form whats_on takes ("tonight", "friday 20:00", ' +
                '"tomorrow evening").',
            ),
          tv_region: tvRegionInput,
          details: z
            .boolean()
            .default(false)
            .describe("true: include each programme's description (bigger results)."),
          limit: z
            .number()
            .int()
            .min(1)
            .max(100)
            .default(GRID_PAGE)
            .describe(
              `Airings per page (default ${GRID_PAGE}), from the start of the day. A day is ` +
                "often 2 pages, and over 100 airings on a children's channel: see totalPages.",
            ),
          page: z.number().int().min(1).max(50).default(1).describe('Results page, from 1.'),
        }),
        annotations: READ_ONLY,
      },
      (input) =>
        runTool(context, 'channel_schedule', async () => {
          const { view, region } = await liveView(context, input.tv_region);
          const channel = view.channel(region, input.channel);
          const date = parseDay(input.date ?? 'today', context.now());
          if (date === undefined) {
            throw new EpgError(
              'invalid',
              '`date` must be "today", "tomorrow", a weekday, a date such as "25 december" or ' +
                'yyyy-MM-dd.',
            );
          }
          if (!view.dates.includes(date)) throw new EpgError('invalid', coverage(view).text);
          const to = londonMidnight(nextDate(date)) / 1000;
          // A time with the day ("tonight", "friday 20:00") starts the list there, so an evening
          // is page 1 and not the end of page 2.
          const asked = parseWhen(input.date ?? 'today', context.now()) ?? 0;
          const from = Math.max(londonMidnight(date), Math.min(asked, to * 1000 - 1)) / 1000;
          const airings = view
            .schedule(channel.sid)
            .filter((p) => p.start < to && p.end > from)
            .map((p) => view.airing(p, channel, input.details));
          const paged = pageOf(airings, input.limit, input.page);
          const pictured = await withImages(context, paged.items);
          return jsonResult(
            {
              channel: channel.name,
              channelNumber: channel.number,
              region: region.name,
              date: isoDate(date),
              airings: pictured.airings,
              page: paged.page,
              totalPages: paged.totalPages,
              total: paged.total,
              images: pictured.images,
              ...freshness(view),
            },
            { count: paged.items.length, tmdbCalls: pictured.tmdbCalls },
          );
        }),
    );

    server.registerTool(
      'find_on_tv',
      {
        title: 'Find on TV',
        description:
          'When a film or series is on UK live TV in the next 7 days (Sky guide, UK time). Use ' +
          'for "is Paddington on TV this week?", "when is EastEnders on?". Prefer tmdb_id + ' +
          'type (from search) for an exact match; query matches guide titles, which Sky ' +
          'sometimes shortens. For streaming, use where_to_watch.' +
          IMAGES_NOTE,
        inputSchema: z.object({
          tmdb_id: z
            .number()
            .int()
            .positive()
            .max(100_000_000)
            .optional()
            .describe('The TMDb id, from search. Matches airings the guide linked to TMDb.'),
          type: mediaTypeInput
            .optional()
            .describe('movie or tv: required with tmdb_id (search results say which).'),
          query: z
            .string()
            .min(1)
            .max(100)
            .optional()
            .describe('A title to match in the guide, when there is no TMDb id.'),
          days: z
            .number()
            .int()
            .min(1)
            .max(7)
            .default(7)
            .describe('How many days ahead to look (1 to 7, default 7).'),
          free_to_air: z
            .boolean()
            .default(false)
            .describe('true: only UK free-to-air (Freeview) channels, for viewers without Sky.'),
          from: z
            .string()
            .max(40)
            .optional()
            .describe(
              'Look from this time instead of now, in the formats whats_on takes ("tomorrow", ' +
                '"friday 18:00", "21:00").',
            ),
          tv_region: tvRegionInput,
          limit: z
            .number()
            .int()
            .min(1)
            .max(50)
            .default(FOUND_PAGE)
            .describe(
              `Most airings to return (default ${FOUND_PAGE}); total says how many there are.`,
            ),
        }),
        annotations: READ_ONLY,
      },
      (input) =>
        runTool(context, 'find_on_tv', async () => {
          if (input.tmdb_id === undefined && input.query === undefined) {
            throw new EpgError('invalid', 'Give tmdb_id (with type) or query.');
          }
          const { view, region } = await liveView(context, input.tv_region);
          const start = parseWhen(input.from ?? 'now', context.now());
          if (start === undefined) {
            throw new EpgError(
              'invalid',
              '`from` must be "now", a clock time, a day with a time such as "friday 18:00", ' +
                'or an ISO date-time.',
            );
          }
          const from = Math.floor(start / 1000);
          const to = from + input.days * DAY_SECONDS;

          let programmes: Iterable<Programme>;
          let matchedBy: 'tmdb_id' | 'title';
          if (input.tmdb_id !== undefined) {
            // Movie and TV ids are separate: 1396 is one film and a different series.
            if (input.type === undefined) {
              throw new EpgError('invalid', '`type` is required with tmdb_id: movie or tv.');
            }
            matchedBy = 'tmdb_id';
            programmes = view.byTmdb(input.type, input.tmdb_id);
          } else {
            matchedBy = 'title';
            const query = normalise(input.query ?? '');
            if (query === '') throw new EpgError('invalid', '`query` needs letters or digits.');
            programmes = [...view.all()].filter((p) => titleMatches(p, query));
          }
          const found = view.tvAirings(
            region,
            programmes,
            from,
            to,
            (c) => !input.free_to_air || isFreeToAir(c.name),
          );
          const airings = found
            .slice(0, input.limit)
            .map((f) => view.airing(f.programme, f.channel));
          const pictured = await withImages(context, airings);
          return jsonResult(
            {
              matchedBy,
              region: region.name,
              airings: pictured.airings,
              total: found.length,
              images: pictured.images,
              ...freshness(view),
            },
            {
              count: airings.length,
              total: found.length,
              matchedBy,
              tmdbCalls: pictured.tmdbCalls,
            },
          );
        }),
    );

    server.registerTool(
      'list_channels',
      {
        title: 'List TV channels',
        description:
          'Sky channels and their numbers in a TV region, or (regions: true) the regions ' +
          'themselves. Sky names are short and regional ("BBC One EMidHD", "SkySp PL HD"), so ' +
          "use this to find a channel's exact name or number. Other live-TV tools already " +
          'accept loose names such as "BBC One".',
        inputSchema: z.object({
          tv_region: tvRegionInput,
          type: channelTypeInput,
          query: z
            .string()
            .min(1)
            .max(64)
            .optional()
            .describe(
              'Only channels whose name contains this ("film"), or that Sky abbreviates from ' +
                'it ("sky sports" finds "SkySp PL HD").',
            ),
          regions: z
            .boolean()
            .default(false)
            .describe('true: list the TV regions (names and bouquet:subBouquet ids) instead.'),
          limit: z
            .number()
            .int()
            .min(1)
            .max(400)
            .default(100)
            .describe('Channels per page (default 100).'),
          page: z.number().int().min(1).max(20).default(1).describe('Results page, from 1.'),
        }),
        annotations: READ_ONLY,
      },
      (input) =>
        runTool(context, 'list_channels', async () => {
          if (input.regions) {
            const view = await storeView(context);
            const regions = view.regions().map((r) => ({
              name: r.name,
              id: r.key,
              ...(r.nation === undefined ? {} : { nation: r.nation }),
            }));
            return jsonResult(
              {
                regions,
                note:
                  'Pass a name or id as tv_region. Regions without a name (bouquets 4105, ' +
                  '4109, 4110) cover Scotland, Wales and Northern Ireland; their ids work but ' +
                  'the guide does not say which is which.',
                ...freshness(view),
              },
              { count: regions.length },
            );
          }
          const { view, region } = await liveView(context, input.tv_region);
          const channels = view
            .channels(region)
            .filter((c) => c.type === input.type)
            .filter((c) => input.query === undefined || channelMatches(c, input.query))
            .map((c) => ({ number: c.number, name: c.name, ...(c.hd ? { hd: true } : {}) }));
          const paged = pageOf(channels, input.limit, input.page);
          return jsonResult(
            {
              region: region.name,
              channels: paged.items,
              page: paged.page,
              totalPages: paged.totalPages,
              total: paged.total,
              ...freshness(view),
            },
            { count: paged.items.length, total: paged.total },
          );
        }),
    );
  },
};
