import type { z } from 'zod';
import type { Logger } from '../util/logger.js';
import { isFreeToAir } from './freeToAir.js';
import { Interner, type Programme, slimProgramme } from './slim.js';
import { type AiringsResult, EpgError, type EpgSource } from './types.js';
import {
  ChannelsFile,
  EPG_BASE_URL,
  FILE_PATH,
  Manifest,
  RegionsFile,
  ScheduleFile,
} from './upstream.js';
import { EpgView } from './view.js';

const MINUTE = 60_000;
const DAY_SECONDS = 86_400;
/** A held guide not confirmed current for this long is worth a short wait for a newer one. */
const OLD_MS = 6 * 60 * MINUTE;

export interface EpgStoreOptions {
  fetch: typeof fetch;
  logger: Logger;
  /** Sky region name used when a call doesn't give one. */
  defaultTvRegion: string;
  now?: () => number;
  baseUrl?: string;
  /** Least time between syncs once data is loaded (the EPG changes about every 12 hours). */
  refreshMs?: number;
  /** Least time between attempts while nothing has loaded yet. */
  retryMs?: number;
  /** Per-file request timeout. Day files are ~7 MB. */
  timeoutMs?: number;
  /** The manifest is tiny: a host that can't send it quickly isn't worth waiting for. */
  manifestTimeoutMs?: number;
  /** Longest one sync holds up streaming answers, or any call when an old guide is held. */
  maxWaitMs?: number;
  /** Longest one sync holds up a live-TV call with no guide held, which has nothing else to say. */
  maxFirstLoadWaitMs?: number;
}

/** What the live-TV tools need from the store. */
export interface LiveTvSource extends EpgSource {
  /**
   * The guide held in memory; a sync that is due runs behind it. Waits, up to a limit, only when
   * nothing is held or the guide is hours old. Throws `EpgError('unavailable')` with no data.
   */
  view(): Promise<EpgView>;
  readonly defaultTvRegion: string;
}

export function isLiveTvSource(source: EpgSource): source is LiveTvSource {
  return 'view' in source && typeof source.view === 'function';
}

interface StoredFile {
  hash: string;
  etag?: string;
  value: RegionsFile | ChannelsFile | readonly Programme[];
}

type Fetched<T> = { status: 'not_modified' } | { status: 'ok'; value: T; etag?: string };

/**
 * The Popcorn EPG, synced into memory the way its README asks: fetch the manifest (with
 * If-None-Match), compare each file's hash with the copy held, fetch only files that changed
 * (with If-None-Match on their last ETag), and drop days the manifest no longer lists.
 *
 * Lazy unless `keepFresh()` is running (the server starts it): the first live-TV call syncs,
 * then at most once per `refreshMs`. Concurrent calls share one sync. A failed sync keeps the last good data, marks it stale, and keeps the files it did
 * fetch for the next attempt. Nothing goes to disk.
 *
 * A slow or hanging host must not hold up answers: calls get the held guide while a sync runs, and
 * where they do wait, the limit counts from the start of the sync, so many calls share one wait.
 */
export class EpgStore implements LiveTvSource {
  readonly defaultTvRegion: string;
  readonly #fetch: typeof fetch;
  readonly #logger: Logger;
  readonly #now: () => number;
  readonly #base: string;
  readonly #refreshMs: number;
  readonly #retryMs: number;
  readonly #timeoutMs: number;
  readonly #manifestTimeoutMs: number;
  readonly #maxWaitMs: number;
  readonly #maxFirstLoadWaitMs: number;

  /** The newest copy of each file, which may be ahead of `#view` after a failed sync. */
  #files = new Map<string, StoredFile>();
  #manifestEtag: string | undefined;
  #view: EpgView | undefined;
  #failed = false;
  /** When `#view` was last known to be what the host publishes. */
  #confirmedAt = Number.NEGATIVE_INFINITY;
  #lastAttempt = Number.NEGATIVE_INFINITY;
  /** The sync under way, and when it started on the monotonic clock. */
  #syncing: { done: Promise<void>; startedAt: number } | undefined;

  constructor(options: EpgStoreOptions) {
    this.defaultTvRegion = options.defaultTvRegion;
    this.#fetch = options.fetch;
    this.#logger = options.logger;
    this.#now = options.now ?? Date.now;
    this.#base = options.baseUrl ?? EPG_BASE_URL;
    this.#refreshMs = options.refreshMs ?? 10 * MINUTE;
    this.#retryMs = options.retryMs ?? MINUTE;
    this.#timeoutMs = options.timeoutMs ?? 60_000;
    this.#manifestTimeoutMs = options.manifestTimeoutMs ?? 5_000;
    this.#maxWaitMs = options.maxWaitMs ?? 10_000;
    this.#maxFirstLoadWaitMs = options.maxFirstLoadWaitMs ?? 30_000;
  }

  async view(): Promise<EpgView> {
    return this.#current(this.#maxFirstLoadWaitMs);
  }

  /**
   * Sync now and whenever one falls due, with no call needed: the guide loads at startup instead
   * of on the first live-TV call, and a server left idle overnight doesn't answer the morning's
   * first question from yesterday's copy. Returns a function that stops it.
   */
  keepFresh(): () => void {
    this.#startDueSync();
    const timer = setInterval(() => this.#startDueSync(), Math.min(this.#retryMs, this.#refreshMs));
    timer.unref();
    return () => clearInterval(timer);
  }

  /** Start a sync unless one is running or the last attempt was too recent. */
  #startDueSync(): void {
    const interval = this.#view === undefined ? this.#retryMs : this.#refreshMs;
    if (this.#syncing === undefined && this.#now() - this.#lastAttempt >= interval) {
      this.#lastAttempt = this.#now();
      const done = this.#sync().finally(() => {
        this.#syncing = undefined;
      });
      this.#syncing = { done, startedAt: performance.now() };
    }
  }

  /** The held guide, starting a sync when one is due. `firstLoadWaitMs` applies with none held. */
  async #current(firstLoadWaitMs: number): Promise<EpgView> {
    this.#startDueSync();
    if (this.#view === undefined) await this.#waitForSync(firstLoadWaitMs);
    else if (this.#isOld()) await this.#waitForSync(this.#maxWaitMs);
    if (this.#view === undefined) {
      throw new EpgError('unavailable', 'Live TV data is unavailable');
    }
    return this.#view;
  }

  /** Wait for the sync under way, if any, until `maxMs` after it started. */
  async #waitForSync(maxMs: number): Promise<void> {
    if (this.#syncing === undefined) return;
    const { done, startedAt } = this.#syncing;
    const left = startedAt + maxMs - performance.now();
    if (left <= 0) return;
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, left);
    });
    await Promise.race([done, limit]);
    clearTimeout(timer);
  }

  #isOld(): boolean {
    return this.#now() - this.#confirmedAt >= OLD_MS;
  }

  async airingsFor(
    tmdb: { id: number; type: 'movie' | 'tv' },
    options: { tvRegion?: string; days?: number; limit?: number; freeToAir?: boolean } = {},
  ): Promise<AiringsResult> {
    const view = await this.#current(this.#maxWaitMs);
    const region = view.region(options.tvRegion ?? this.defaultTvRegion);
    const from = Math.floor(this.#now() / 1000);
    const days = Math.min(Math.max(options.days ?? 7, 1), 7);
    const found = view.tvAirings(
      region,
      view.byTmdb(tmdb.type, tmdb.id),
      from,
      from + days * DAY_SECONDS,
      (channel) => options.freeToAir !== true || isFreeToAir(channel.name),
    );
    return {
      airings: found
        .slice(0, options.limit ?? 3)
        .map(({ programme, channel }) => view.airing(programme, channel)),
      asOf: view.asOf,
      ...(view.stale ? { stale: true as const } : {}),
    };
  }

  /** One sync: never throws; failures are logged and leave the last good data in place. */
  async #sync(): Promise<void> {
    const started = this.#now();
    try {
      const manifest = await this.#get('manifest.json', this.#manifestEtag, Manifest);
      if (manifest.status === 'not_modified' && this.#view !== undefined) {
        this.#failed = false;
        this.#confirmedAt = this.#now();
        this.#logger.debug('epg unchanged');
        return;
      }
      if (manifest.status === 'not_modified') {
        // A 304 with nothing held: ask again without the validator, once. A 304 to a request
        // that sent none is the upstream misbehaving, and retrying would loop.
        if (this.#manifestEtag === undefined) throw new Error('304 for the manifest unasked');
        this.#manifestEtag = undefined;
        return await this.#sync();
      }
      const { dates, files, generatedAt } = manifest.value;
      const hashes = new Map(
        files.filter((file) => FILE_PATH.test(file.path)).map((file) => [file.path, file.hash]),
      );
      const wanted = ['regions.json', 'channels.json', ...dates.map((d) => `schedules/${d}.json`)];
      for (const path of this.#files.keys()) {
        if (!wanted.includes(path)) this.#files.delete(path);
      }
      let fetched = 0;
      for (const path of wanted) {
        const hash = hashes.get(path);
        if (hash === undefined) throw new Error(`manifest lists no ${path}`);
        const held = this.#files.get(path);
        if (held?.hash === hash) {
          continue;
        }
        const answer = await this.#getFile(path, held?.etag);
        if (answer.status === 'not_modified') {
          if (held === undefined) throw new Error(`304 for ${path} with nothing held`);
          this.#files.set(path, { ...held, hash });
          continue;
        }
        fetched += 1;
        // Kept straight away, so a later file failing doesn't cost this download again.
        this.#files.set(path, {
          hash,
          value: answer.value,
          ...(answer.etag === undefined ? {} : { etag: answer.etag }),
        });
      }

      const days = new Map<string, readonly Programme[]>();
      for (const date of dates) {
        days.set(date, this.#files.get(`schedules/${date}.json`)?.value as readonly Programme[]);
      }
      const view = new EpgView(
        {
          generatedAt,
          dates,
          regions: this.#files.get('regions.json')?.value as RegionsFile,
          channels: this.#files.get('channels.json')?.value as ChannelsFile,
          days,
        },
        () => this.#failed || this.#isOld(),
      );
      // Swap only once everything loaded: a half-finished sync never shows.
      this.#view = view;
      this.#manifestEtag = manifest.etag;
      this.#failed = false;
      this.#confirmedAt = this.#now();
      this.#logger.info('epg synced', {
        days: dates.length,
        fetched,
        reused: wanted.length - fetched,
        ms: this.#now() - started,
      });
    } catch (error) {
      this.#failed = true;
      this.#logger.warn('epg sync failed', { error, keptOldData: this.#view !== undefined });
    }
  }

  async #getFile(path: string, etag: string | undefined): Promise<Fetched<StoredFile['value']>> {
    if (path === 'regions.json') return this.#get(path, etag, RegionsFile);
    if (path === 'channels.json') return this.#get(path, etag, ChannelsFile);
    const answer = await this.#get(path, etag, ScheduleFile);
    if (answer.status === 'not_modified') return answer;
    const intern = new Interner();
    const programmes: Programme[] = [];
    for (const channel of answer.value.channels) {
      for (const programme of channel.programmes) {
        programmes.push(slimProgramme(channel.sid, programme, intern));
      }
    }
    return {
      status: 'ok',
      value: programmes,
      ...(answer.etag === undefined ? {} : { etag: answer.etag }),
    };
  }

  /** GET one EPG file, conditionally. Paths are fixed or checked against FILE_PATH. */
  async #get<T extends z.ZodType>(
    path: string,
    etag: string | undefined,
    schema: T,
  ): Promise<Fetched<z.infer<T>>> {
    const url = new URL(path, this.#base);
    if (!url.href.startsWith(this.#base) || url.search !== '' || url.hash !== '') {
      throw new Error('bad EPG path');
    }
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (etag !== undefined) headers['If-None-Match'] = etag;
    const res = await this.#fetch(url, {
      method: 'GET',
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(
        path === 'manifest.json' ? this.#manifestTimeoutMs : this.#timeoutMs,
      ),
    });
    this.#logger.debug('epg call', { path: url.pathname, status: res.status });
    if (res.status === 304) return { status: 'not_modified' };
    if (!res.ok) throw new Error(`EPG answered ${res.status} for ${url.pathname}`);
    const parsed = schema.safeParse(await res.json());
    if (!parsed.success) throw new Error(`unexpected EPG data in ${url.pathname}`);
    const tag = res.headers.get('etag');
    return { status: 'ok', value: parsed.data, ...(tag === null ? {} : { etag: tag }) };
  }
}
