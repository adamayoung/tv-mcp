import { londonIso } from '../time.js';
import { normalise, type Programme } from './slim.js';
import { type Airing, EpgError } from './types.js';
import type { ChannelsFile, RegionsFile } from './upstream.js';

/** A Sky region: a (bouquet, subBouquet) pair, named for England, by number elsewhere. */
export interface Region {
  /** "4101:20". */
  readonly key: string;
  readonly bouquet: number;
  readonly subBouquet: number;
  /** "East Midlands HD", or the key when regions.json doesn't name it. */
  readonly name: string;
  readonly hd?: boolean;
  readonly nation?: string;
}

/** A channel as numbered in one region. */
export interface RegionChannel {
  readonly sid: string;
  readonly name: string;
  /** Opaque: radio "0101" is not TV "101". */
  readonly number: string;
  readonly type: string;
  readonly hd: boolean;
}

/** Everything the store loaded from one sync, indexed. Immutable: a new sync builds a new one. */
export interface EpgData {
  readonly generatedAt: string;
  /** London days the guide covers, `yyyyMMdd`, ascending. */
  readonly dates: readonly string[];
  readonly regions: RegionsFile;
  readonly channels: ChannelsFile;
  /** Programmes per day file, in file order. */
  readonly days: ReadonlyMap<string, readonly Programme[]>;
}

const regionKey = (bouquet: number, subBouquet: number) => `${bouquet}:${subBouquet}`;

/** Read-side of the EPG: region and channel resolution, schedules, lookups by TMDb id. */
export class EpgView {
  readonly asOf: string;
  readonly dates: readonly string[];
  readonly #isStale: () => boolean;
  readonly #sidMaps = new Map<string, Map<string, RegionChannel>>();
  readonly #regions = new Map<string, Region>();
  readonly #channelsByRegion = new Map<string, RegionChannel[]>();
  /** Per region: the kept entry for each hidden variant or second number, by `sid:<sid>` and `number:<number>`. */
  readonly #variants = new Map<string, Map<string, RegionChannel>>();
  readonly #bySid = new Map<string, Programme[]>();
  readonly #byTmdb = new Map<string, Programme[]>();

  /** `isStale` says whether this data may be older than it should be. */
  constructor(data: EpgData, isStale: () => boolean = () => false) {
    this.asOf = data.generatedAt;
    this.#isStale = isStale;
    this.dates = [...data.dates].sort();

    for (const r of data.regions.regions) {
      const key = regionKey(r.bouquet, r.subBouquet);
      this.#regions.set(key, {
        key,
        bouquet: r.bouquet,
        subBouquet: r.subBouquet,
        name: `${r.name} ${r.isHD ? 'HD' : 'SD'}`,
        hd: r.isHD,
        ...(r.nation === undefined ? {} : { nation: r.nation }),
      });
    }

    const secondNumbers = new Map<string, { sid: string; number: string }[]>();
    for (const channel of data.channels.channels) {
      for (const numbering of channel.channelNumbers) {
        for (const ref of numbering.regions) {
          const key = regionKey(ref.bouquet, ref.subBouquet);
          if (!this.#regions.has(key)) {
            this.#regions.set(key, {
              key,
              bouquet: ref.bouquet,
              subBouquet: ref.subBouquet,
              name: key,
            });
          }
          let list = this.#channelsByRegion.get(key);
          if (list === undefined) this.#channelsByRegion.set(key, (list = []));
          const index = list.findIndex((c) => c.sid === channel.sid);
          const existing = list[index];
          const entry: RegionChannel = {
            sid: channel.sid,
            name: channel.name,
            number: numbering.channelNumber,
            type: channel.type,
            hd: channel.isHD ?? false,
          };
          // A channel with two numbers in one region is listed once, at its lower number. The
          // other number still resolves (see #variants).
          if (existing === undefined) list.push(entry);
          else {
            const lower = compareNumbers(entry.number, existing.number) < 0;
            if (lower) list[index] = entry;
            const { sid, number } = lower ? existing : entry;
            push(secondNumbers, key, { sid, number });
          }
        }
      }
    }
    for (const list of this.#channelsByRegion.values()) {
      list.sort((a, b) => compareNumbers(a.number, b.number));
    }

    // Day files overlap around midnight: keep one programme per channel and start time.
    const seen = new Set<string>();
    for (const date of this.dates) {
      for (const programme of data.days.get(date) ?? []) {
        const id = `${programme.sid}@${programme.start}`;
        if (seen.has(id)) continue;
        seen.add(id);
        push(this.#bySid, programme.sid, programme);
      }
    }
    for (const [sid, list] of this.#bySid) {
      list.sort((a, b) => a.start - b.start);
      const joined = joinSplits(list);
      this.#bySid.set(sid, joined);
      for (const programme of joined) {
        if (programme.tmdb !== undefined) {
          push(this.#byTmdb, `${programme.tmdb.type}:${programme.tmdb.id}`, programme);
        }
      }
    }
    for (const list of this.#byTmdb.values()) list.sort((a, b) => a.start - b.start);

    // Sky lists many channels twice, SD and HD (Film4 855, Film4 HD 313), so one film showed
    // twice. Keep one variant per region: one with listings, then HD, then the lowest number.
    // Timeshift channels (Film4+1, Christmas24+) are separate channels, not variants.
    const listed = (c: RegionChannel) => (this.#bySid.get(c.sid)?.length ?? 0) > 0;
    const better = (a: RegionChannel, b: RegionChannel) =>
      Number(listed(b)) - Number(listed(a)) ||
      Number(b.hd) - Number(a.hd) ||
      compareNumbers(a.number, b.number);
    for (const [key, list] of this.#channelsByRegion) {
      const best = new Map<string, RegionChannel>();
      for (const c of list) {
        const group = variantKey(c);
        const held = best.get(group);
        if (held === undefined || better(c, held) < 0) best.set(group, c);
      }
      const hidden = new Map<string, RegionChannel>();
      for (const c of list) {
        const kept = best.get(variantKey(c));
        if (kept === undefined || kept === c) continue;
        hidden.set(`sid:${c.sid}`, kept);
        hidden.set(`number:${c.number}`, kept);
      }
      const shown = list.filter((c) => !hidden.has(`sid:${c.sid}`));
      for (const { sid, number } of secondNumbers.get(key) ?? []) {
        const kept = hidden.get(`sid:${sid}`) ?? shown.find((c) => c.sid === sid);
        if (kept !== undefined) hidden.set(`number:${number}`, kept);
      }
      if (hidden.size === 0) continue;
      this.#variants.set(key, hidden);
      this.#channelsByRegion.set(key, shown);
    }
  }

  /** True when the last sync failed, or this data hasn't been confirmed current for hours. */
  get stale(): boolean {
    return this.#isStale();
  }

  // ---- Regions ---------------------------------------------------------------------------

  /** Regions with channels in the guide, named ones first. */
  regions(): Region[] {
    return [...this.#regions.values()]
      .filter((region) => this.#channelsByRegion.has(region.key))
      .sort(
        (a, b) =>
          Number(a.hd === undefined) - Number(b.hd === undefined) ||
          a.bouquet - b.bouquet ||
          a.subBouquet - b.subBouquet,
      );
  }

  /**
   * A region by name ("East Midlands HD", "london", "London SD"; HD when not said) or
   * "bouquet:subBouquet" ("4101:20", "4105:3").
   */
  region(input: string): Region {
    const text = input.trim();
    const numbered = /^(\d{1,5})\s*:\s*(\d{1,4})$/.exec(text);
    let found: Region | undefined;
    if (numbered !== null) {
      found = this.#regions.get(regionKey(Number(numbered[1]), Number(numbered[2])));
    } else {
      let wanted = normalise(text);
      let hd = true;
      const variant = / (hd|sd)$/.exec(wanted);
      if (variant !== null) {
        hd = variant[1] === 'hd';
        wanted = wanted.slice(0, -3);
      }
      const named = [...this.#regions.values()].filter(
        (region) =>
          region.hd === hd && normalise(region.name.slice(0, -3)) === wanted && wanted !== '',
      );
      found = named.find((region) => this.#channelsByRegion.has(region.key)) ?? named[0];
    }
    if (found === undefined) {
      const names = this.regions()
        .filter((region) => region.hd !== undefined)
        .map((region) => region.name);
      throw new EpgError(
        'invalid',
        `Unknown TV region "${text.slice(0, 64)}". Closest: ${closest(text, names).join(', ')}. ` +
          'Regions outside England go by bouquet:subBouquet (list_channels with regions: true).',
      );
    }
    if (!this.#channelsByRegion.has(found.key)) {
      throw new EpgError(
        'not_found',
        `The TV guide has no channels for ${found.name} (${found.key}). Only England regions ` +
          'have names; Scotland, Wales and Northern Ireland are under bouquets 4105, 4109 and ' +
          '4110 by bouquet:subBouquet (list_channels with regions: true lists them).',
      );
    }
    return found;
  }

  // ---- Channels --------------------------------------------------------------------------

  /** The region's channels in number order (TV and radio), one variant of each (HD over SD). */
  channels(region: Region): readonly RegionChannel[] {
    return this.#channelsByRegion.get(region.key) ?? [];
  }

  /**
   * A channel in the region by number ("101", radio "0101") or name: ignoring case, punctuation
   * and "HD" ("sky news" -> "Sky News HD"), then by prefix ("BBC One" -> "BBC One EMidHD"), then
   * as Sky's abbreviation ("Sky Sports Main Event" -> "SkySpMainEvHD", "Sky Sports Premier
   * League" -> "SkySp PL HD"). Failing those, the same with the name put Sky's way ("BBC 1" ->
   * "BBC One"), then without a closing "TV" or "Channel" ("Together TV" -> "Together"), then as a
   * name with letters left out ("Sky Documentaries" -> "SkyDocmntrsHD"). At each step TV wins
   * over radio, then the lowest number. Radio stations also go by what people call them ("Radio
   * 4", "6 Music", "World Service"), and "Sky Cinema ..." looks among the Sky Cinema channels.
   */
  channel(region: Region, input: string): RegionChannel {
    const text = input.trim();
    const list = this.channels(region);
    if (/^\d{1,5}$/.test(text)) {
      const byNumber =
        list.find((c) => c.number === text) ??
        this.#variants.get(region.key)?.get(`number:${text}`);
      if (byNumber !== undefined) return byNumber;
      // "5" and "4seven" are names too: only a number that names nothing is an error.
      if (!list.some((c) => compact(c.name).startsWith(text))) {
        throw new EpgError(
          'invalid',
          `No channel is numbered ${text} in ${region.name}. Use list_channels to see the numbers.`,
        );
      }
    }
    // Sky Cinema's channels drop "Cinema" and change with the season, so they go by their block:
    // "Sky Cinema Sci-Fi" is "Sky ScFi/HorHD" (311) there, not "Sky Sci-Fi HD" (145).
    const cinema = SKY_CINEMA.exec(text);
    if (cinema !== null) {
      const block = list.filter(isSkyCinema);
      const theme = (cinema[1] ?? '').trim();
      const match = theme === '' ? undefined : block.find((c) => isCinemaTheme(c.name, theme));
      if (match !== undefined) return match;
      if (block.length > 0) {
        const names = block.map((c) => `${c.name} (${c.number})`).join(', ');
        throw new EpgError(
          'invalid',
          `No channel called "${text.slice(0, 64)}" in ${region.name}. Sky Cinema channels: ${names}.`,
        );
      }
    }
    // TV before radio across every step, so "Gold" finds U&Gold HD before Gold Radio.
    const tv = list.filter((c) => c.type === 'tv');
    const radio = list.filter((c) => c.type !== 'tv');
    // Each round is tried on TV, then on radio, before the next.
    const rounds: ((name: string) => boolean)[][] = [];
    const steps = (query: string): ((name: string) => boolean)[] => {
      const wanted = compact(query);
      const words = nameTokens(query);
      return [
        (name) => wanted !== '' && channelKeys(name).includes(wanted),
        (name) => wanted !== '' && channelKeys(name).some((key) => key.startsWith(wanted)),
        (name) => words.length >= 2 && abbreviates(nameTokens(name), words),
      ];
    };
    for (const query of queryVariants(text)) rounds.push(steps(query));
    const short = withoutSuffix(text);
    rounds.push([(name) => channelKeys(name).includes(short)]);
    const words = nameTokens(text);
    rounds.push([(name) => contracts(nameTokens(name), words)]);
    const search = (pools: RegionChannel[][]): RegionChannel | undefined => {
      for (const round of rounds) {
        for (const pool of pools) {
          for (const matches of round) {
            const match = pool.find((c) => matches(c.name));
            if (match !== undefined) return match;
          }
        }
      }
      return undefined;
    };
    // A "+" asks for a timeshift or a "+" channel: "ITV+1" is "ITV1+1", not "ITV1 HD".
    const plus = (pool: RegionChannel[]) => pool.filter((c) => c.name.includes('+'));
    const found =
      (text.includes('+') ? search([plus(tv), plus(radio)]) : undefined) ?? search([tv, radio]);
    if (found !== undefined) return found;
    // BBC stations go without "BBC": "World Service" is "BBC World Sv". Radio only, and last,
    // so a bare "One" or "Four" stays unknown.
    if (!/^bbc\b/i.test(text)) {
      const bbc = `BBC ${text}`;
      const bbcWords = nameTokens(bbc);
      for (const matches of [
        ...steps(bbc),
        (name: string) => contracts(nameTokens(name), bbcWords),
      ]) {
        const match = radio.find((c) => matches(c.name));
        if (match !== undefined) return match;
      }
    }
    const names = closest(
      text,
      list.map((c) => c.name),
    ).map((name) => `${name} (${list.find((c) => c.name === name)?.number ?? '?'})`);
    throw new EpgError(
      'invalid',
      `No channel called "${text.slice(0, 64)}" in ${region.name}. Closest: ${names.join(', ')}.`,
    );
  }

  /**
   * The channel with this sid in the region, if the region has it. A hidden SD variant answers
   * as the kept one, so an airing only the SD listing links to TMDb still shows, once.
   */
  channelBySid(region: Region, sid: string): RegionChannel | undefined {
    let map = this.#sidMaps.get(region.key);
    if (map === undefined) {
      map = new Map(this.channels(region).map((c) => [c.sid, c]));
      for (const [key, kept] of this.#variants.get(region.key) ?? []) {
        if (key.startsWith('sid:')) map.set(key.slice(4), kept);
      }
      this.#sidMaps.set(region.key, map);
    }
    return map.get(sid);
  }

  /**
   * Programmes on the region's TV channels still on air after `from` and starting before `to`
   * (epoch seconds), soonest first, with their channel. Radio is left out, and so are channels
   * `keep` refuses: that filter runs before the dedupe, so a free-to-air airing can't lose to a
   * lower-numbered pay simulcast of the same programme.
   */
  tvAirings(
    region: Region,
    programmes: Iterable<Programme>,
    from: number,
    to: number,
    keep: (channel: RegionChannel) => boolean = () => true,
  ): { programme: Programme; channel: RegionChannel }[] {
    const found: { programme: Programme; channel: RegionChannel }[] = [];
    for (const programme of programmes) {
      if (programme.end <= from || programme.start >= to) continue;
      const channel = this.channelBySid(region, programme.sid);
      if (channel === undefined || channel.type !== 'tv' || !keep(channel)) continue;
      found.push({ programme, channel });
    }
    found.sort(
      (a, b) =>
        a.programme.start - b.programme.start || compareNumbers(a.channel.number, b.channel.number),
    );
    // A region carries other regions' variants too (BBC One EMidHD 101, BBC One Lon HD 951, BBC
    // Two Wales): keep one of each programme, on the lowest number, which sorts first. By title,
    // not TMDb id, since one variant can be matched and another not. Known limit: the same title
    // starting at the same time on two different channels shows once (nearly always a simulcast).
    const seen = new Set<string>();
    return found.filter(({ programme }) => {
      const key = `${programme.start}|${normalise(programme.title)}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  // ---- Programmes ------------------------------------------------------------------------

  /** A channel's programmes, by start time. */
  schedule(sid: string): readonly Programme[] {
    return this.#bySid.get(sid) ?? [];
  }

  /** The programme on air at `time` (epoch seconds), and the one after it. */
  onAt(sid: string, time: number): { now?: Programme; next?: Programme } {
    const list = this.schedule(sid);
    let low = 0;
    let high = list.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if ((list[mid]?.start ?? 0) <= time) low = mid + 1;
      else high = mid;
    }
    const candidate = list[low - 1];
    const now = candidate !== undefined && candidate.end > time ? candidate : undefined;
    const next = list[low];
    return { ...(now === undefined ? {} : { now }), ...(next === undefined ? {} : { next }) };
  }

  /** Airings of one TMDb title, by start time (every channel, every region). */
  byTmdb(type: 'movie' | 'tv', id: number): readonly Programme[] {
    return this.#byTmdb.get(`${type}:${id}`) ?? [];
  }

  /** Every programme, channel by channel. */
  *all(): Iterable<Programme> {
    for (const list of this.#bySid.values()) yield* list;
  }

  /**
   * A programme in the lean result shape, numbered for the region's channel. Grids (whats_on,
   * channel_schedule) leave the description out unless asked, to stay well under 10 KB a page.
   */
  airing(programme: Programme, channel: RegionChannel, withDescription = true): Airing {
    // The guide links radio programmes to TV series of the same name ("Midnight Mass" on Radio 4
    // to the Netflix drama), so a radio airing carries no TMDb match or the facts it brought.
    // The matching itself is fixed upstream.
    const p: Programme =
      channel.type === 'radio'
        ? {
            sid: programme.sid,
            start: programme.start,
            end: programme.end,
            title: programme.title,
            ...(programme.description === undefined ? {} : { description: programme.description }),
          }
        : programme;
    return {
      channel: channel.name,
      channelNumber: channel.number,
      start: londonIso(p.start * 1000),
      end: londonIso(p.end * 1000),
      title: p.title,
      ...(p.season === undefined ? {} : { season: p.season }),
      ...(p.episode === undefined ? {} : { episode: p.episode }),
      ...(p.premiere === undefined ? {} : { premiere: p.premiere }),
      ...(p.tmdb === undefined ? {} : { tmdb: { id: p.tmdb.id, type: p.tmdb.type } }),
      ...(p.genres === undefined ? {} : { genres: [...p.genres] }),
      ...(p.certification === undefined ? {} : { certification: p.certification }),
      ...(p.rating === undefined ? {} : { rating: p.rating }),
      ...(p.description === undefined || !withDescription ? {} : { description: p.description }),
    };
  }
}

function push<T>(map: Map<string, T[]>, key: string, value: T): void {
  const list = map.get(key);
  if (list === undefined) map.set(key, [value]);
  else list.push(value);
}

/** The longest filler between two parts of one programme that still joins them (seconds). */
const MAX_SPLIT_GAP = 10 * 60;

/**
 * One channel's schedule (by start) with programmes Sky split around a short filler joined back
 * up ("Spy Game" 21:00-21:56, a 5-minute filler, "Spy Game" 22:01-23:50 -> 21:00-23:50).
 */
function joinSplits(list: readonly Programme[]): Programme[] {
  const out: Programme[] = [];
  for (let i = 0; i < list.length; i += 1) {
    let current = list[i];
    if (current === undefined) continue;
    for (;;) {
      const end = current.end;
      // The next part: the first later programme starting within the gap that is the same.
      let j = i + 1;
      while (j < list.length && (list[j]?.start ?? Infinity) - end <= MAX_SPLIT_GAP) {
        if (sameProgramme(current, list[j])) break;
        j += 1;
      }
      const next = list[j];
      // With no gap there was no filler: these are separate showings (hourly news, teleshopping).
      if (next === undefined || next.start - end > MAX_SPLIT_GAP || next.start <= end) break;
      // Only fillers in between: everything fits inside the gap.
      const between = list.slice(i + 1, j);
      if (!between.every((p) => p.start >= end && p.end <= next.start)) break;
      current = { ...current, end: next.end };
      i = j;
    }
    out.push(current);
  }
  return out;
}

/** Two listings are parts of one programme: same title, episode, and film or description. */
function sameProgramme(a: Programme, b: Programme | undefined): boolean {
  if (b === undefined || normalise(a.title) !== normalise(b.title)) return false;
  if (a.season !== b.season || a.episode !== b.episode) return false;
  if (a.tmdb?.type === 'movie') return b.tmdb?.type === 'movie' && a.tmdb.id === b.tmdb.id;
  return a.description !== undefined && a.description === b.description;
}

/**
 * Channels with the same key are SD/HD/UHD variants of one channel: "Film4", "Film4 HD" ->
 * "tv|film4". "+" is kept as a word, so "Film4+1" and "Christmas24+" (timeshifts) stay apart.
 */
function variantKey(channel: RegionChannel): string {
  const name = channel.name
    .toLowerCase()
    .replace(/\+/g, 'plus')
    .replace(/[^a-z0-9]+/g, '')
    .replace(/u?hd$/, '');
  return `${channel.type}|${name}`;
}

/** Channel numbers in Sky's order: shorter first ("101" before "0101"), then as text. */
export function compareNumbers(a: string, b: string): number {
  return a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);
}

/** A name with case, punctuation, spaces and a trailing "HD" removed: "BBC One EMidHD" -> "bbconeemid". */
export function compact(name: string): string {
  return normalise(name).replace(/ /g, '').replace(/hd$/, '');
}

/**
 * A list_channels filter: the compact query inside the name ("bbc one", "film"), or two or more
 * query words that the name's leading words shorten ("sky sports" -> "SkySp PL HD"). The query
 * put Sky's way ("BBC 1" -> "BBC One", "Channel 5" -> "5") has to start the name.
 */
export function nameMatches(name: string, query: string): boolean {
  const keys = channelKeys(name);
  const wanted = compact(query);
  if (wanted !== '' && keys.some((key) => key.includes(wanted))) return true;
  if (keys.includes(withoutSuffix(query))) return true;
  const tokens = nameTokens(name);
  const variants = queryVariants(query);
  // BBC stations go without "BBC": "world service" finds "BBC World Sv".
  if (tokens[0] === 'bbc' && !/^bbc\b/i.test(query.trim())) variants.push(`BBC ${query}`);
  return variants.some((variant) => {
    const start = compact(variant);
    if (start !== '' && keys.some((key) => key.startsWith(start))) return true;
    const words = nameTokens(variant);
    if (words.length < 2) return false;
    return tokens.some((_, i) => {
      const leading = tokens.slice(0, i + 1);
      return abbreviates(leading, words) || contracts(leading, words);
    });
  });
}

/**
 * Sky Cinema's channels, by Sky's own numbering: they drop "Cinema" from their names and are
 * renamed for seasons and pop-ups ("Sky Christmas HD", "IndianaJonesHD"), so the name can't say.
 * Christmas24 (312) and Film4 (313) follow the block.
 */
const SKY_CINEMA_NUMBERS = { from: 301, to: 311 };
const SKY_CINEMA = /^sky\s*(?:cinema|movies)\b(.*)$/i;

function isSkyCinema(channel: RegionChannel): boolean {
  if (channel.type !== 'tv' || !/^\d{3}$/.test(channel.number)) return false;
  const number = Number(channel.number);
  return number >= SKY_CINEMA_NUMBERS.from && number <= SKY_CINEMA_NUMBERS.to;
}

/**
 * A list_channels filter on a channel: `nameMatches`, and "sky cinema" (which none of them is
 * called) for the Sky Cinema channels, or one of them by its theme ("sky cinema sci-fi").
 */
export function channelMatches(channel: RegionChannel, query: string): boolean {
  const cinema = SKY_CINEMA.exec(query.trim());
  if (cinema === null) return nameMatches(channel.name, query);
  const theme = (cinema[1] ?? '').trim();
  return isSkyCinema(channel) && (theme === '' || isCinemaTheme(channel.name, theme));
}

/** A Sky Cinema channel by its theme, with or without "Sky": "Premiere", "Indiana Jones". */
function isCinemaTheme(name: string, theme: string): boolean {
  return nameMatches(name, `Sky ${theme}`) || nameMatches(name, theme);
}

/** A channel name's match keys: compact, and without UKTV's "U&" ("U&Dave HD" -> "dave"). */
function channelKeys(name: string): string[] {
  const key = compact(name);
  return (key.startsWith('uand') ? [key, key.slice(4)] : [key]).filter((k) => k !== '');
}

const NUMBER_WORDS = ['one', 'two', 'three', 'four', 'five'];

/**
 * What people call channels that Sky names otherwise, the name as given first: "BBC 1" is "BBC
 * One", "Film Four" is "Film 4", "Channel 5" is "5", and Sky Cinema drops "Cinema".
 */
function queryVariants(text: string): string[] {
  // The "PL" of "SkySp PL HD" would pass for "plus", so this one goes by "SkySp+" alone.
  if (/^sky sports plus$/i.test(text)) return ['Sky Sports+'];
  // Every Sky Sports channel shortens "Sky Sports"; the one people mean is Main Event.
  if (/^sky sports$/i.test(text.trim())) return ['Sky Sports Main Event', text];
  const variants = [text];
  const inWords = text.replace(
    /^bbc\s*([1-4])\b/i,
    (_, digit: string) => `BBC ${NUMBER_WORDS[Number(digit) - 1] ?? digit}`,
  );
  if (inWords !== text) variants.push(inWords);
  const inDigits = text.replace(
    /(\w\s+)(one|two|three|four|five)\b/i,
    (_, before: string, word: string) => `${before}${NUMBER_WORDS.indexOf(word.toLowerCase()) + 1}`,
  );
  if (inDigits !== text) variants.push(inDigits);
  const channel = /^channel\s*(\d)$/i.exec(inDigits);
  if (channel?.[1] !== undefined && channel[1] !== '4') variants.push(channel[1]);
  if (/^sky cinema /i.test(text)) variants.push(text.replace(/^sky cinema /i, 'Sky '));
  const station = bbcStation(inDigits);
  if (station !== undefined) variants.push(station);
  // "Crime and Investigation" is "Crime+Inv HD": the joining word isn't in Sky's name.
  const joined = text.replace(/\s+(?:and|&|\+)\s+/gi, ' ');
  if (joined !== text) variants.push(joined);
  return variants;
}

/**
 * Sky's name for a BBC radio station said the everyday way: "Radio 4" and "BBC Radio 4" are "BBC
 * R4", "5 Live" is "BBC R5L", "5 Live Sports Extra" "BBC R5SX", "6 Music" "BBC R6 Music" and
 * "1Xtra" "BBC R1X".
 */
function bbcStation(text: string): string | undefined {
  const said = /^(?:bbc\s+)?(?:radio\s*)?(\d)\s*(.*)$/i.exec(text.trim());
  if (said === null) return undefined;
  const digit = said[1] ?? '';
  const rest = (said[2] ?? '').trim().toLowerCase();
  const radio = /^(?:bbc\s+)?radio/i.test(text.trim());
  if (rest === 'live') return `BBC R${digit}L`;
  if (/^(?:live\s+)?sports?\s+extra$/.test(rest)) return `BBC R${digit}SX`;
  if (rest === 'xtra') return `BBC R${digit}X`;
  if (rest === 'music') return `BBC R${digit} Music`;
  return radio ? `BBC R${digit}${rest === '' ? '' : ` ${said[2]?.trim() ?? ''}`}` : undefined;
}

/** The compact name without the "TV" or "Channel" that Sky leaves off: "Together TV" -> "together". */
function withoutSuffix(text: string): string {
  return compact(text.replace(/\s+(?:tv|channel)$/i, ''));
}

/**
 * A name split into lower-case words at spaces, punctuation, digits and case changes, without
 * "hd": "SkySpMainEvHD" -> sky, sp, main, ev; "SkySp PL HD" -> sky, sp, pl.
 */
export function nameTokens(name: string): string[] {
  return (name.normalize('NFKD').match(/[A-Z]+(?![a-z])|[A-Z]?[a-z]+|\d+/g) ?? [])
    .map((token) => token.toLowerCase())
    .filter((token) => token !== 'hd');
}

/**
 * True when every word of a channel name abbreviates the query's words in order, each as a
 * prefix of one word ("sp" for "sports") or the initials of several ("pl" for "premier league"),
 * using up the whole query.
 */
export function abbreviates(name: readonly string[], query: readonly string[]): boolean {
  const step = (n: number, q: number): boolean => {
    if (n === name.length) return q === query.length;
    if (q === query.length) return false;
    const token = name[n] ?? '';
    if ((query[q] ?? '').startsWith(token) && step(n + 1, q + 1)) return true;
    for (let k = 2; k <= token.length && q + k <= query.length; k += 1) {
      const initials = query
        .slice(q, q + k)
        .map((word) => word[0])
        .join('');
      if (initials === token && step(n + 1, q + k)) return true;
    }
    return false;
  };
  return name.length > 0 && step(0, 0);
}

/**
 * True when the channel name is the query with letters left out, its words perhaps run together:
 * "SkyDocmntrsHD" for "Sky Documentaries", "SkySp F'ball HD" for "Sky Sports Football". Every
 * query word must keep its first letter, and the name at least half the query's letters. Looser
 * than `abbreviates`, so try that first.
 */
export function contracts(name: readonly string[], query: readonly string[]): boolean {
  const letters = name.join('');
  // A name that keeps under half the letters isn't that channel: "CNN" for "Cartoon Network".
  if (letters.length * 2 < query.join('').length) return false;
  const step = (at: number, q: number): boolean => {
    const word = query[q];
    if (word === undefined) return at === letters.length;
    if (letters[at] !== word[0]) return false;
    // Take letters for this word while they follow in order; the next word may start at any point.
    let from = 0;
    for (let i = at; i < letters.length; i += 1) {
      const found = word.indexOf(letters[i] ?? '', from);
      if (found < 0) return false;
      from = found + 1;
      if (step(i + 1, q + 1)) return true;
    }
    return false;
  };
  return query.length >= 2 && step(0, 0);
}

/** Up to `count` candidates closest to `query`: prefix, then substring, then edit distance. */
export function closest(query: string, candidates: readonly string[], count = 5): string[] {
  const q = compact(query);
  const score = (candidate: string) => {
    const c = compact(candidate);
    if (q !== '' && c.startsWith(q)) return 0;
    if (q !== '' && c.includes(q)) return 1;
    return 2 + distance(q, c);
  };
  return [...new Set(candidates)]
    .map((candidate) => ({ candidate, score: score(candidate) }))
    .sort((a, b) => a.score - b.score || a.candidate.localeCompare(b.candidate))
    .slice(0, count)
    .map((entry) => entry.candidate);
}

/** Levenshtein distance. */
function distance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      current[j] = Math.min(
        (previous[j] ?? 0) + 1,
        (current[j - 1] ?? 0) + 1,
        (previous[j - 1] ?? 0) + cost,
      );
    }
    previous = current;
  }
  return previous[b.length] ?? 0;
}
