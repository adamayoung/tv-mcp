/**
 * The contract between the Popcorn EPG store (src/epg/) and the tools that show live-TV airings.
 * Streaming tools (title_details, where_to_watch) only use `EpgSource.airingsFor`; the live-TV
 * tools use the full store.
 */

/** One programme on one channel, ready to put in a tool result. Lean: no keywords, no images. */
export interface Airing {
  channel: string;
  /** Opaque string, never a number: radio "0101" is not TV "101". */
  channelNumber: string;
  /** ISO 8601 in Europe/London with offset, e.g. 2026-12-09T21:00:00+00:00. */
  start: string;
  end: string;
  title: string;
  season?: number;
  episode?: number;
  /** Only present when true. */
  premiere?: true;
  tmdb?: { id: number; type: 'movie' | 'tv' };
  genres?: string[];
  /** GB / BBFC. */
  certification?: string;
  rating?: number;
  /** Cut to 200 characters. */
  description?: string;
}

export interface AiringsResult {
  airings: Airing[];
  /** The EPG's `generatedAt`. */
  asOf: string;
  /** Set when the last sync failed, or none has succeeded for hours, and this is older data. */
  stale?: true;
}

export interface EpgSource {
  /**
   * Upcoming airings (starting from now) of one TMDb title in a Sky region, soonest first.
   * Throws `EpgError('unavailable')` when no EPG data could be loaded. `freeToAir` keeps to UK
   * free-to-air channels.
   */
  airingsFor(
    tmdb: { id: number; type: 'movie' | 'tv' },
    options?: { tvRegion?: string; days?: number; limit?: number; freeToAir?: boolean },
  ): Promise<AiringsResult>;
}

/**
 * - `unavailable`: the EPG couldn't be fetched and nothing is cached.
 * - `invalid`: bad input; the message is ours, safe to show (e.g. unknown channel, with matches).
 * - `not_found`: no such channel or region.
 */
export type EpgErrorKind = 'unavailable' | 'invalid' | 'not_found';

export class EpgError extends Error {
  readonly kind: EpgErrorKind;

  constructor(kind: EpgErrorKind, message: string) {
    super(message);
    this.name = 'EpgError';
    this.kind = kind;
  }
}

export function isEpgError(error: unknown, kind?: EpgErrorKind): error is EpgError {
  return error instanceof EpgError && (kind === undefined || error.kind === kind);
}

/** Until the EPG store is wired in: every call says live TV is unavailable. */
export const unavailableEpg: EpgSource = {
  airingsFor: () => Promise.reject(new EpgError('unavailable', 'Live TV data is unavailable')),
};
