# Upstream data quirks

What the real TMDb and Popcorn EPG data look like, and how tv-mcp copes. Read this before you
change matching, the EPG view or provider handling. Anything marked **upstream** should be fixed
in `adamayoung/popcorn-epg`, not worked around here.

## Popcorn EPG

**Size and sync**

- About 7 MB per day file and a 7-day window. A full sync takes about 5.5 s and uses about 37 MB
  of heap after slimming.
- The publisher runs every 12 hours. `asOf` is the manifest's `generatedAt`. If it is more than
  about 13 hours old, the publisher is stuck (**upstream**), not tv-mcp.

**Regions**

- Only the England bouquets resolve to names in `regions.json`: 4097 (SD) and 4101 (HD).
- Bouquets 4105, 4109 and 4110 (Scotland, Wales and Northern Ireland) have channels but no
  names. They work by id ("4109:2").
- The default region is East Midlands HD (4101:20).

**Channel names**

- Sky names are short and regional: "BBC One EMidHD", "BBC One Lon HD", "SkySpMainEvHD",
  "SkySp PL HD", "U&Dave HD", "5 HD".
- People say "BBC 1", "Sky Documentaries" and "Together TV" where Sky has "BBC One EMidHD",
  "SkyDocmntrsHD" and "Together". `EpgView.channel` tries the closest reading first and the
  loosest (letters left out) last.
- The same channel can have SD and HD entries (Film4 855, Film4 HD 313), with the same
  listings. `EpgView` keeps one per region: one with listings, then HD, then the lowest
  number. Names match ignoring case, punctuation and a trailing "HD"/"UHD"; "+" counts, so
  timeshifts (Film4+1, Christmas24+) stay as channels of their own. An SD number still
  resolves, to the kept channel.
- A region also carries other regions' variants at high numbers (BBC One Lon HD on 951). So one
  showing appears several times: `tvAirings` keeps the lowest number.
- `channelNumber` is an opaque string, and radio "0101" is not TV "101".
- Sky Cinema's channels drop "Cinema" and are renamed for seasons and pop-ups (SkyPremiereHD,
  Sky Christmas HD, IndianaJonesHD), so "Sky Cinema ..." goes by Sky's numbers, 301 to 311
  (`SKY_CINEMA_NUMBERS` in `view.ts`, hand-kept). "Sky Cinema Sci-Fi" is Sky ScFi/HorHD (311)
  there, not Sky Sci-Fi HD (145).
- BBC radio is "BBC R4", "BBC R5L", "BBC R6 Music", "BBC World Sv": `bbcStation` in `view.ts`
  maps "Radio 4", "5 Live" and "6 Music", and a station also answers without "BBC".

**Programmes**

- Day files overlap around midnight, so we dedupe by `sid@start`.
- Titles carry "New:" prefixes and "..." truncation, which `cleanTitle` and `truncated` handle.
- Sky sometimes cuts a long title and continues it in the description ("Alvin And The
  Chipmunks:" + "...Chipwrecked"). Stitching them back together is **upstream**.
- Sky splits some films around a 5-minute filler (Spy Game 21:00-21:56, filler, 22:01-23:50).
  `joinSplits` in `view.ts` joins parts with the same title and episode and the same film id
  (or the same description), when there is a gap of 10 minutes or less. With no gap they are
  separate showings (hourly Sky News, teleshopping) and stay apart.
- TMDb tags adult cartoons (The Simpsons, South Park) just like children's ones: Animation and
  Comedy, no Kids. So the Kids filter also goes by the certificate (`genres.ts`).
- Odd metadata exists, such as a boxing event as "season 2026, episode 568" (**upstream**).

**TMDb matching** (**upstream**)

- Generic titles get matched to random films: BBC Breakfast to The Breakfast Club (2108),
  Law & Order to a Western, and Daily Mass, Songs and Evening News rated 10/10.
- These matches bring wrong genres, certificates and ratings with them, and radio programmes can
  carry bogus film ids.
- Radio programmes are linked to TV series of the same name ("Midnight Mass" and "Today" on
  Radio 4, "The Newsroom" on the World Service): 79 of 711 on 24 December 2026. `EpgView.airing`
  leaves the match and its facts off every radio airing.
- `slim.ts` drops a film match on anything with season or episode numbers. A one-word title with
  no episode numbers still gets through until popcorn-epg fixes its matcher.

## TMDb

**Providers**

- TMDb renames providers and lists tiers separately:
  - All 4 is now "Channel 4" (103), and Channel 4 Plus is 2311.
  - My5 is now "5" (333).
  - Apple TV Plus is now "Apple TV" (350); the shop that had that name is "Apple TV Store" (2).
  - U is still listed as "UKTV Play" (137).
  - Netflix is 8, with Ads 1796 and Kids 175.
  - Prime Video is 9, with Ads 2100.
  - Paramount Plus is 531, with Premium 2303 and Basic with Ads 2304.
  - ITVX Premium is 2300.
  - Names can have trailing spaces ("Paramount Plus Apple TV Channel "), so trim them.
- `test/fixtures/tmdb/gb-providers-2026-12.json` is a recorded live GB list, and a test checks
  `MY_SERVICES` against it.
- The watch providers `link` is TMDb's watch page, not the service's own page.
- Free and ad-funded services (iPlayer, ITVX, Channel 4, 5) appear under `free` or `ads`, not
  `flatrate`. A flatrate-only filter misses them.
- The movie and TV lists differ, so an all-types filter looks names up in both.
- The country code is GB. TMDb has no "UK" and answers as if nothing were available there, so
  `regionCode()` maps it.

**Credits**

- Presenters and newsreaders are credited as "Self" in the Talk and News genres, just like their
  guests. `episode_count` (TV credits in `combined_credits`) tells a person's own show from an
  interview.

**Endpoints**

- `search/multi` can't filter by year, so we filter after the fact, and say so.
- Trending has no `page` in the OpenAPI spec, but TMDb honours it.
- Recommendations alone are weak for some titles (Severance gave Emergence and Blood Drive). We
  blend in `/similar`, drop titles under 50 votes and rank by a vote-weighted rating.
- The v4 auth endpoints aren't in the v3 OpenAPI spec.

**Fixtures**

- There is no TMDb token in cloud sessions.
- Use the TMDb Swift package's recorded JSON (`adamayoung/TMDb`,
  `Tests/TMDbTests/Resources/json`) or the OpenAPI spec's example responses
  (`developer.themoviedb.org/openapi/tmdb-api.json`), trimmed.
- The spec's movie recommendations example is empty.
