import { beforeAll, describe, expect, it } from 'vitest';
import { genreFilter } from '../../src/epg/genres.js';
import { cleanTitle } from '../../src/epg/slim.js';
import { EpgStore } from '../../src/epg/store.js';
import { isEpgError } from '../../src/epg/types.js';
import type { Programme } from '../../src/epg/slim.js';
import {
  abbreviates,
  channelMatches,
  EpgView,
  nameMatches,
  nameTokens,
} from '../../src/epg/view.js';
import { createLogger } from '../../src/util/logger.js';
import { fakeEpg } from '../fakeEpg.js';

let view: EpgView;

beforeAll(async () => {
  const store = new EpgStore({
    fetch: fakeEpg().fetch,
    logger: createLogger({ level: 'silent' }),
    defaultTvRegion: 'East Midlands HD',
  });
  view = await store.view();
});

function errorOf(run: () => unknown): Error {
  try {
    run();
  } catch (error) {
    return error as Error;
  }
  throw new Error('expected an error');
}

describe('cleanTitle', () => {
  it.each([
    ['New: Sister Wives', 'Sister Wives'],
    ['Long Lost Family: Born Without...', 'Long Lost Family: Born Without'],
    ['New: ...Auction House', 'Auction House'],
    ["New: I'm a Celebrity... Get Me Out of Here!", "I'm a Celebrity... Get Me Out of Here!"],
    ['Newsnight', 'Newsnight'],
  ])('%s -> %s', (raw, clean) => {
    expect(cleanTitle(raw)).toBe(clean);
  });
});

describe('region resolution', () => {
  it.each([
    ['East Midlands HD', '4101:20', 'East Midlands HD'],
    ['east midlands', '4101:20', 'East Midlands HD'],
    ['East Midlands SD', '4097:20', 'East Midlands SD'],
    ['London', '4101:1', 'London HD'],
    ['4101:20', '4101:20', 'East Midlands HD'],
    ['4109:2', '4109:2', '4109:2'],
  ])('%s', (input, key, name) => {
    expect(view.region(input)).toMatchObject({ key, name });
  });

  it('suggests close names for an unknown region', () => {
    const error = errorOf(() => view.region('East Midland'));
    expect(isEpgError(error, 'invalid')).toBe(true);
    expect(error.message).toMatch(/Closest: East Midlands HD/);
  });

  it('explains regions that are named but have no channels', () => {
    const error = errorOf(() => view.region('Grampian'));
    expect(isEpgError(error, 'not_found')).toBe(true);
    expect(error.message).toMatch(/4105, 4109 and 4110/);
  });

  it('lists only regions that have channels', () => {
    const keys = view.regions().map((r) => r.key);
    expect(keys).toEqual(['4097:1', '4097:20', '4101:1', '4101:20', '4109:2']);
  });
});

describe('channel resolution', () => {
  const em = () => view.region('East Midlands HD');

  it('numbers channels per region, as opaque strings', () => {
    const channels = view.channels(em());
    expect(channels.map((c) => c.number)).toEqual(['101', '102', '103', '313', '951', '0101']);
    expect(channels[0]).toMatchObject({ name: 'BBC One EMidHD', type: 'tv', hd: true });
    expect(view.channels(view.region('London'))[0]?.name).toBe('BBC One Lon HD');
  });

  it('keeps one variant of each channel, HD over SD, and keeps timeshifts', () => {
    const names = (region: string) => view.channels(view.region(region)).map((c) => c.name);
    // Film4 (855, SD) and Film4 HD (313) carry the same listings: only HD is shown.
    expect(names('East Midlands HD')).toContain('Film4 HD');
    expect(names('East Midlands HD')).not.toContain('Film4');
    // Film4+1 airs an hour later, so it is a channel of its own.
    expect(names('London')).toEqual(expect.arrayContaining(['Film4 HD', 'Film4+1']));
    expect(names('London')).not.toContain('Film4');
    // The SD number still works, as the HD channel.
    expect(view.channel(em(), '855')).toMatchObject({ name: 'Film4 HD', number: '313' });
    expect(view.channelBySid(em(), '4045')).toMatchObject({ name: 'Film4 HD' });
  });

  it.each([
    ['101', 'BBC One EMidHD'],
    ['0101', 'BBC R1'],
    ['BBC One EMidHD', 'BBC One EMidHD'],
    ['bbc one emid', 'BBC One EMidHD'],
    ['BBC One', 'BBC One EMidHD'],
    ['BBC One Lon', 'BBC One Lon HD'],
    ['Film4', 'Film4 HD'],
    ['ITV', 'ITV1 HD'],
    ['bbc r1', 'BBC R1'],
  ])('%s -> %s', (input, name) => {
    expect(view.channel(em(), input).name).toBe(name);
  });

  it('rejects an unknown number', () => {
    const error = errorOf(() => view.channel(em(), '999'));
    expect(isEpgError(error, 'invalid')).toBe(true);
    expect(error.message).toMatch(/No channel is numbered 999 in East Midlands HD/);
  });

  it('lists the 5 closest names for an unknown channel', () => {
    const error = errorOf(() => view.channel(em(), 'BBC Too'));
    expect(isEpgError(error, 'invalid')).toBe(true);
    expect(error.message).toMatch(/Closest: BBC Two HD \(102\)/);
    expect((error.message.split('Closest: ')[1] ?? '').split('), ')).toHaveLength(5);
  });
});

describe('genreFilter', () => {
  it('matches names across the movie and TV lists, and ids', () => {
    expect(genreFilter(['Science Fiction'])(['Sci-Fi & Fantasy'])).toBe(true);
    expect(genreFilter(['sci-fi'])(['Science Fiction'])).toBe(true);
    expect(genreFilter([80])(['Drama', 'Crime'])).toBe(true);
    expect(genreFilter(['80'])(['Drama'])).toBe(false);
    expect(genreFilter(['Comedy'])(undefined)).toBe(false);
  });

  it.each([
    ['a programme tagged Kids', ['Kids', 'Comedy'], undefined, true],
    ['Bluey', ['Animation', 'Comedy', 'Family', 'Kids'], 'U', true],
    ['a family film', ['Family', 'Comedy'], 'PG', true],
    ['an uncertificated cartoon', ['Animation', 'Action & Adventure'], undefined, true],
    ['Regular Show', ['Animation', 'Comedy'], 'PG', true],
    ['The Simpsons', ['Animation', 'Comedy'], '12', false],
    ['Family Guy', ['Animation', 'Comedy'], '15', false],
    ['South Park', ['Animation', 'Comedy'], '18', false],
    ['an uncertificated cartoon comedy', ['Animation', 'Comedy'], undefined, false],
    ['Young Sheldon', ['Comedy', 'Family'], '15', false],
    ['a drama', ['Drama'], 'U', false],
  ])('Kids: %s', (_, genres, certification, expected) => {
    for (const wanted of ['Kids', 'children', 10762]) {
      expect(genreFilter([wanted])(genres, certification)).toBe(expected);
    }
  });

  it('still finds every cartoon under Animation', () => {
    expect(genreFilter(['Animation'])(['Animation', 'Comedy'], '18')).toBe(true);
    expect(genreFilter(['Kids', 'Animation'])(['Animation', 'Comedy'], '18')).toBe(true);
  });

  it('rejects unknown genres', () => {
    const error = errorOf(() => genreFilter(['Sportsball']));
    expect(isEpgError(error, 'invalid')).toBe(true);
    expect(error.message).toMatch(/Unknown genre "Sportsball"/);
  });
});

describe("Sky's abbreviated channel names", () => {
  it('splits names into words', () => {
    expect(nameTokens('SkySpMainEvHD')).toEqual(['sky', 'sp', 'main', 'ev']);
    expect(nameTokens('SkySp PL HD')).toEqual(['sky', 'sp', 'pl']);
    expect(nameTokens('BBC One EMidHD')).toEqual(['bbc', 'one', 'e', 'mid']);
    expect(nameTokens('TNTSports1 HD')).toEqual(['tnt', 'sports', '1']);
  });

  it.each([
    ['SkySpMainEvHD', 'Sky Sports Main Event', true],
    ['SkySp PL HD', 'Sky Sports Premier League', true],
    ['BBC R4', 'BBC Radio 4', true],
    ['SkySp PL HD', 'Sky Sports', false],
    ['SkySp F1 HD', 'Sky Sports Premier League', false],
  ])('%s abbreviates "%s": %s', (name, query, expected) => {
    expect(abbreviates(nameTokens(name), nameTokens(query))).toBe(expected);
  });
});

describe('nameMatches (list_channels query)', () => {
  it.each([
    ['SkySp PL HD', 'sky sports', true],
    ['SkySpMainEvHD', 'Sky Sports', true],
    ['SkySpMainEvHD', 'sky sports main', true],
    ['Sky News HD', 'sky sports', false],
    ['BBC One EMidHD', 'bbc one', true],
    ['BBC One EMidHD', 'emid', true],
    ['5 HD', '5star', false],
    ['Film4 HD', 'film', true],
    ['BBC One EMidHD', 'BBC 1', true],
    ['BBC Two HD', 'BBC2', true],
    ['BBC R1', 'BBC 1', false],
    ['BBC Two HD', 'BBC 1', false],
    ['5 HD', 'Channel 5', true],
    ['BBC R5L', 'Channel 5', false],
    ['SkyDocmntrsHD', 'Sky Documentaries', true],
    ["SkySp F'ball HD", 'Sky Sports Football', true],
    ['SkySp Golf HD', 'Sky Sports Football', false],
    ['Together', 'Together TV', true],
  ])('%s matches "%s": %s', (name, query, expected) => {
    expect(nameMatches(name, query)).toBe(expected);
  });
});

describe('tvAirings', () => {
  it('keeps one of the same programme on regional variants, the lowest number', () => {
    const region = view.region('4101:20');
    const programmes = view.byTmdb('tv', 1871);
    const found = view.tvAirings(region, programmes, 0, Number.MAX_SAFE_INTEGER);
    expect(found.length).toBeGreaterThan(0);
    const keys = found.map((f) => `${f.programme.start}|${f.programme.title}`);
    expect(new Set(keys).size).toBe(keys.length);
    expect(found.every((f) => f.channel.number === '101')).toBe(true);
  });

  it('filters channels before the dedupe, so a refused channel never hides a kept one', () => {
    const region = view.region('4101:20');
    const programmes = view.byTmdb('tv', 1871);
    const all = view.tvAirings(region, programmes, 0, Number.MAX_SAFE_INTEGER);
    const found = view.tvAirings(
      region,
      programmes,
      0,
      Number.MAX_SAFE_INTEGER,
      (c) => c.number !== '101',
    );
    expect(found).toHaveLength(all.length);
    expect(found.every((f) => f.channel.number === '951')).toBe(true);
  });
});

/** A one-region view with these channels and no listings: [name, ...numbers]. */
function lineUp(...channels: [name: string, ...numbers: string[]][]): EpgView {
  const regions = [{ bouquet: 4101, subBouquet: 20 }];
  return new EpgView({
    generatedAt: '2026-12-09T09:46:07Z',
    dates: ['20261211'],
    regions: { regions: [{ bouquet: 4101, subBouquet: 20, name: 'East Midlands', isHD: true }] },
    channels: {
      channels: channels.map(([name, ...numbers], i) => ({
        sid: String(i + 1),
        name,
        type: numbers[0]?.startsWith('0') === true ? 'radio' : 'tv',
        channelNumbers: numbers.map((channelNumber) => ({ channelNumber, regions })),
      })),
    },
    days: new Map(),
  });
}

describe('channel names as people say them', () => {
  // Sky's names and numbers in East Midlands HD, December 2026.
  const v = lineUp(
    ['BBC One EMidHD', '101'],
    ['BBC Two HD', '102'],
    ['5 HD', '105'],
    ['Sky Atlantic HD', '108'],
    ['SkyDocmntrsHD', '114'],
    ['BBC Three HD', '115'],
    ['BBC Four HD', '116'],
    ['Discovery HD', '125'],
    ['4seven', '137'],
    ['Together', '170'],
    ['TalkingPictures', '324'],
    ['SkySpMainEvHD', '401'],
    ['SkySp PL HD', '402'],
    ["SkySp F'ball HD", '403'],
    ['SkySp+ HD', '404'],
    ['Racing TV HD', '424'],
    ['GB News HD', '512'],
    ['SkyDocumntrs', '814'],
    ['BBC One Lon HD', '951'],
    ['BBC R1', '0101'],
    ['BBC R2', '0102'],
    ['BBC R4', '0104'],
  );
  const find = (input: string) => v.channel(v.region('East Midlands HD'), input).name;

  it.each([
    ['BBC 1', 'BBC One EMidHD'],
    ['BBC1', 'BBC One EMidHD'],
    ['bbc1 hd', 'BBC One EMidHD'],
    ['BBC 1 London', 'BBC One Lon HD'],
    ['BBC 2', 'BBC Two HD'],
    ['BBC 3', 'BBC Three HD'],
    ['BBC4', 'BBC Four HD'],
    ['BBC Radio 1', 'BBC R1'],
    ['BBC Radio Four', 'BBC R4'],
    ['Channel Five', '5 HD'],
    ['Sky Documentaries', 'SkyDocmntrsHD'],
    ['Sky Sports Football', "SkySp F'ball HD"],
    ['Sky Sports Premier League', 'SkySp PL HD'],
    ['Sky Sports Plus', 'SkySp+ HD'],
    ['Together TV', 'Together'],
    ['Talking Pictures TV', 'TalkingPictures'],
    ['Discovery Channel', 'Discovery HD'],
    ['Racing TV', 'Racing TV HD'],
  ])('%s -> %s', (input, name) => {
    expect(find(input)).toBe(name);
  });

  it.each(['BBC Too', 'Sky Sports Action', 'Sky Max', 'GB TV', 'Four'])(
    'still refuses "%s"',
    (input) => {
      expect(
        isEpgError(
          errorOf(() => find(input)),
          'invalid',
        ),
      ).toBe(true);
    },
  );
});

describe('radio, Sky Cinema and timeshift names as people say them', () => {
  // Sky's names and numbers in East Midlands HD, 24 December 2026.
  const v = lineUp(
    ['ITV1 HD', '103'],
    ['5 HD', '105'],
    ['Sky Comedy HD', '113'],
    ['Crime+Inv HD', '139'],
    ['Sky Sci-Fi HD', '145'],
    ['5ACTION', '153'],
    ['ITV1+1', '203'],
    ['SkyPremiereHD', '301'],
    ['Sky Christmas HD', '302'],
    ['SkyAnimationHD', '303'],
    ['SkyHallmark+HD', '310'],
    ['Sky ScFi/HorHD', '311'],
    ['Film4 HD', '313'],
    ['Zee Cinema', '708'],
    ['SkySpMainEvHD', '401'],
    ['SkySp PL HD', '402'],
    ['SkySp+ HD', '404'],
    ['Cartoon Net HD', '601'],
    ['CNN HD', '506'],
    ['Together', '170'],
    ['TRT World HD', '886'],
    ['BBC NEWS HD', '503'],
    ['BBC R1', '0101'],
    ['BBC R2', '0102'],
    ['BBC R4', '0104'],
    ['BBC R5L', '0105'],
    ['Radio X', '0111'],
    ['BBC World Sv', '0113'],
    ['BBC Asian Net', '0117'],
    ['BBC R6 Music', '0118'],
    ['BBC R4 Extra', '0123'],
    ['BBC R1X', '0124'],
    ['BBC R5SX', '0127'],
    ['RTÉ Radio 1', '0131'],
  );
  const region = v.region('East Midlands HD');
  const find = (input: string) => v.channel(region, input).name;
  const list = (query: string) =>
    v
      .channels(region)
      .filter((c) => channelMatches(c, query))
      .map((c) => c.name);

  it.each([
    ['Radio 4', 'BBC R4'],
    ['radio 2', 'BBC R2'],
    ['Radio 1', 'BBC R1'],
    ['BBC Radio 4', 'BBC R4'],
    ['Radio 4 Extra', 'BBC R4 Extra'],
    ['6 Music', 'BBC R6 Music'],
    ['BBC 6 Music', 'BBC R6 Music'],
    ['BBC Radio 6 Music', 'BBC R6 Music'],
    ['5 Live', 'BBC R5L'],
    ['Radio 5 Live', 'BBC R5L'],
    ['BBC Radio 5 Live', 'BBC R5L'],
    ['Radio 5', 'BBC R5L'],
    ['5 Live Sports Extra', 'BBC R5SX'],
    ['Radio 1Xtra', 'BBC R1X'],
    ['1Xtra', 'BBC R1X'],
    ['World Service', 'BBC World Sv'],
    ['BBC World Service', 'BBC World Sv'],
    ['Asian Network', 'BBC Asian Net'],
    ['Sky Cinema Sci-Fi', 'Sky ScFi/HorHD'],
    ['Sky Cinema Sci-Fi & Horror', 'Sky ScFi/HorHD'],
    ['Sky Sci-Fi', 'Sky Sci-Fi HD'],
    ['Sky Cinema Premiere', 'SkyPremiereHD'],
    ['Sky Cinema Christmas', 'Sky Christmas HD'],
    ['Sky Cinema Hallmark', 'SkyHallmark+HD'],
    ['Sky Movies Animation', 'SkyAnimationHD'],
    ['Sky Sports', 'SkySpMainEvHD'],
    ['ITV+1', 'ITV1+1'],
    ['ITV1 +1', 'ITV1+1'],
    ['ITV', 'ITV1 HD'],
    ['Crime and Investigation', 'Crime+Inv HD'],
    ['Crime + Investigation', 'Crime+Inv HD'],
    ['Crime & Investigation', 'Crime+Inv HD'],
  ])('%s -> %s', (input, name) => {
    expect(find(input)).toBe(name);
  });

  it('names the Sky Cinema channels when one is not in the guide', () => {
    const error = errorOf(() => find('Sky Cinema Family'));
    expect(isEpgError(error, 'invalid')).toBe(true);
    expect(error.message).toContain('Sky Cinema channels: SkyPremiereHD (301), Sky Christmas HD');
    expect(error.message).not.toContain('Film4');
  });

  it('lists the Sky Cinema channels for "sky cinema", which Sky leaves out of their names', () => {
    const cinema = [
      'SkyPremiereHD',
      'Sky Christmas HD',
      'SkyAnimationHD',
      'SkyHallmark+HD',
      'Sky ScFi/HorHD',
    ];
    expect(list('sky cinema')).toEqual(cinema);
    expect(list('Sky Movies')).toEqual(cinema);
    expect(list('cinema')).toEqual(['Zee Cinema']);
  });

  it('lists radio stations by their everyday names', () => {
    expect(list('radio 4')).toEqual(['BBC R4', 'BBC R4 Extra']);
    expect(list('6 music')).toEqual(['BBC R6 Music']);
    expect(list('world service')).toEqual(['BBC World Sv']);
  });

  it('does not list a channel whose few letters merely occur in the query', () => {
    expect(list('Cartoon Network')).toEqual(['Cartoon Net HD']);
    expect(list('Together TV')).toEqual(['Together']);
  });
});

describe('a channel with two numbers in one region', () => {
  it('is listed once, at the lower number, and answers to both', () => {
    for (const numbers of [
      ['130', '830'],
      ['830', '130'],
    ]) {
      const v = lineUp(['Challenge', ...numbers]);
      const region = v.region('East Midlands HD');
      expect(v.channels(region).map((c) => c.number)).toEqual(['130']);
      expect(v.channel(region, '830')).toMatchObject({ name: 'Challenge', number: '130' });
    }
  });
});

describe('films split around a filler', () => {
  const H = 3600;
  const base = 1_796_850_000;
  const film = { tmdb: { id: 9679, type: 'movie' as const } };
  const synthetic = (programmes: Programme[]) =>
    new EpgView({
      generatedAt: '2026-12-09T09:46:07Z',
      dates: ['20261211'],
      regions: { regions: [{ bouquet: 4101, subBouquet: 20, name: 'East Midlands', isHD: true }] },
      channels: {
        channels: [
          {
            sid: '9',
            name: 'Great! Action',
            type: 'tv',
            channelNumbers: [
              { channelNumber: '328', regions: [{ bouquet: 4101, subBouquet: 20 }] },
            ],
          },
        ],
      },
      days: new Map([['20261211', programmes]]),
    });
  const p = (title: string, start: number, end: number, extra: Partial<Programme> = {}) => ({
    sid: '9',
    title,
    start: base + start,
    end: base + end,
    ...extra,
  });

  it('merges the parts of one film and drops the filler between them', () => {
    const v = synthetic([
      p('Spy Game', 0, 56 * 60, film),
      p('This Week Back Then', 56 * 60, 61 * 60),
      p('Spy Game', 61 * 60, 2 * H + 50 * 60, film),
      p('Late Film', 2 * H + 50 * 60, 5 * H),
    ]);
    expect(v.schedule('9').map((x) => [x.title, x.start - base, x.end - base])).toEqual([
      ['Spy Game', 0, 2 * H + 50 * 60],
      ['Late Film', 2 * H + 50 * 60, 5 * H],
    ]);
    expect(v.byTmdb('movie', 9679)).toHaveLength(1);
  });

  it('merges parts with the same description when there is no TMDb id', () => {
    const v = synthetic([
      p('A Film', 0, H, { description: 'Same.' }),
      p('Filler', H, H + 300),
      p('A Film', H + 300, 2 * H, { description: 'Same.' }),
    ]);
    expect(v.schedule('9')).toHaveLength(1);
  });

  it('leaves back-to-back showings with nothing between them alone', () => {
    const news = { description: 'The latest news.' };
    const v = synthetic([
      p('Sky News Today', 0, H, news),
      p('Sky News Today', H, 2 * H, news),
      p('Sky News Today', 2 * H, 3 * H, news),
    ]);
    expect(v.schedule('9').map((x) => (x.start - base) / H)).toEqual([0, 1, 2]);
  });

  it('leaves back-to-back episodes and long gaps alone', () => {
    const episodes = synthetic([
      p('Friends', 0, 1500, { season: 3, episode: 1, description: 'Ross.' }),
      p('Filler', 1500, 1800),
      p('Friends', 1800, 3300, { season: 3, episode: 2, description: 'Rachel.' }),
    ]);
    expect(episodes.schedule('9')).toHaveLength(3);
    const apart = synthetic([
      p('Spy Game', 0, H, film),
      p('News', H, H + 1800),
      p('Spy Game', H + 1800, 3 * H, film),
    ]);
    expect(apart.schedule('9')).toHaveLength(3);
  });
});
