# Architecture

How a request becomes an answer. `CLAUDE.md` has the rules and `docs/data.md` explains the data
quirks.

## Request path

1. **HTTP** (`src/http/app.ts`). Express serves `GET /healthz`, the OAuth endpoints and
   `POST /mcp`. Each request writes one log line, with the path only and never the query string.
2. **Auth** (`src/auth/`, `src/oauth/`). `/mcp` needs a bearer token issued by our own stateless
   OAuth server. Tokens and codes are AES-GCM sealed (`sealer.ts`) and the server keeps no store.
   - During sign-in the user approves a TMDb v4 request token on themoviedb.org. The callback
     swaps it for an access token, reads the `account_id` and discards the token.
   - Only ids in `ALLOWED_USERS` get through. The request token waits in a sealed cookie scoped
     to `/login/callback`. A callback works once, whichever browser opens it, so nobody can
     finish a sign-in that someone else approved.
   - The tools never act as the user. They use the server's `TMDB_ACCESS_TOKEN`.
3. **MCP** (`src/mcp/server.ts`). A fresh `McpServer` is built for each request (stateless
   Streamable HTTP). Two kinds of client share `POST /mcp` (`src/http/app.ts` picks per request):
   protocol revisions up to 2025-11-25, which open with `initialize`, get plain JSON answers from
   the SDK's Node transport; revision 2026-07-28, which describes itself in every request, goes
   to the SDK's `createMcpHandler`. Both get the same tools, limits and audit line.
   It carries a `ToolContext` (`src/mcp/context.ts`) holding the session,
   `TmdbApi`, the shared cache, the EPG source, defaults, the clock and the logger.
   `wrapToolCalls` applies the per-account rate limits (`READ_CALLS_PER_MINUTE` / `_HOUR`) and
   writes one audit line per call.
4. **Tools** (`src/tools/`). Each module registers its tools. Each handler runs inside
   `runTool`, which maps `TmdbError` and `EpgError` to tool errors with our own wording, never
   upstream text, and returns `jsonResult(data, auditDetails)`.

## TMDb

- `TmdbApi` (`src/tmdb/api.ts`) sends GET only, with a fixed base, `redirect: 'error'`, the
  bearer header and one retry on 429 (waiting at most 2 s). It maps 401, 404 and 429 to
  `TmdbError` kinds.
- `cached(context, kind, key, load)` sits in front of it, backed by the process-wide `TtlCache`:
  - lookup lists (providers, genres): 24 h
  - details (a title with credits and providers, or a title's watch providers): 6 h
  - lists (trending, discover, recommendations, similar): 1 h
  - search: 15 min
- The cache key must hold every input that changes the answer.
- `resolve.ts` turns names into ids for providers and genres. It tries the exact name, then an
  alias's exact name, then a word-prefix match. An unknown name lists the closest matches.

## EPG (live TV)

- `EpgStore` (`src/epg/store.ts`) syncs at most every 10 minutes. The running server starts
  `keepFresh()`, so the guide loads at startup and stays current while nobody calls; without it
  (tests) the first live-TV call syncs.
  - It fetches the manifest with `If-None-Match`, compares hashes and fetches only the changed
    files, with their ETags.
  - It drops days the manifest no longer lists.
  - Calls get the guide in memory while a sync runs behind them. They wait only when nothing is
    loaded yet or the guide hasn't been confirmed for 6 hours: at most 10 s from the start of the
    sync, or 30 s for a live-TV tool's first load.
  - If a sync fails, it keeps the last good data and marks it stale. Files it did fetch are kept
    for the next attempt, but the view only changes once every file has loaded. Nothing goes to
    disk.
- `slim.ts` reduces each upstream programme to a lean `Programme`. It cleans "New:" prefixes and
  "..." truncation, drops placeholders, and drops a film match on an episode.
- `EpgView` (`src/epg/view.ts`) is the read side:
  - regions and channels per `(bouquet, subBouquet)`, with name resolution that understands
    Sky's abbreviations ("SkySp PL HD");
  - schedules per channel, deduped across the day files' midnight overlap, with films that Sky
    split around a filler joined back up;
  - lookups by TMDb id;
  - `channels`, which keeps one SD/HD variant of each channel (HD first), and `tvAirings`, which
    collapses regional variants of one showing to the lowest channel number.
- Streaming tools only see `EpgSource.airingsFor`. The live-TV tools use the whole view through
  `LiveTvSource`. If the EPG is unavailable, streaming answers still come back, with a note.

## My services

- `myServices.ts` holds the curated `MY_SERVICES`, the TMDb GB provider ids for the main UK apps.
  `src/epg/freeToAir.ts` holds the Freeview channel names.
- `trending`, `recommendations` and `search` accept `my_services` or `services`. They then:
  1. check each title's `watch/providers` (cached 6 h, 5 at a time), counting subscription,
     free and ads only;
  2. when the curated set is used, also count an airing on a free-to-air channel in the next 7
     days;
  3. keep the matches, reading up to 3 upstream pages while fewer than 10 are kept;
  4. return `nextPage` so paging stays stable.

## Tests

- `test/tools/harness.ts` connects a real MCP client to the server in memory.
- `test/fakeTmdb.ts` answers from fixtures keyed `'GET /3/<path>'`, and `test/fakeEpg.ts` serves
  the cut-down EPG files, with ETags.
- `expectNoSecrets` checks logs and results for the token.
- No test makes a live call. `npm run smoke` is the only live run.
