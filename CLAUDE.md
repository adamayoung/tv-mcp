# CLAUDE.md

Read-only MCP server for movies, TV and where to watch them in the UK, served over the MCP
Streamable HTTP transport. TypeScript, ESM, Node >= 22, the official MCP TypeScript SDK v2
(`@modelcontextprotocol/server`, `/node`, `/express`; `/client` in tests and the smoke script),
Express 5, zod 4, vitest. Modelled on `adamayoung/tado-mcp`. Data: TMDb (v3, the server's read
token) and the Popcorn EPG (`https://epg.adam-young.co.uk`, static JSON, no auth). `README.md` has
the user-facing docs; `docs/architecture.md` how the parts fit, `docs/data.md` the upstream data
quirks (read it before touching matching or the EPG), `docs/deploy.md` the Azure setup.

## Commands

```sh
npm ci
npm run check        # typecheck + lint + format:check + tests. THE gate: run before every commit/PR
npm test             # vitest only; `npx vitest run test/tools` for one area
npm run format       # prettier --write (format:check fails otherwise)
npm run dev          # tsx watch src/index.ts, listens on 0.0.0.0:3000
npm run build        # tsc -> dist/ (src only)
```

CI (`.github/workflows/ci.yml`, workflow name `CI`) runs the same steps plus `npm run build` on
Node 22 and 24, and builds and starts the Docker image. `deploy.yml` pushes
`ghcr.io/adamayoung/tv-mcp` and deploys to Azure App Service after CI passes on main.

## Hosting

- The app runs on an App Service plan shared with the other MCP servers (`asp-mcp-uksouth` in
  `rg-mcp-shared`). The plan belongs to the `adamayoung/mcp-platform` repo: change its size or
  settings there, never here. Everything else this app uses is in its own resource group.
- Deploy only swaps the container image. The plan is set by `PLAN_ID` when an Owner runs
  `infra/setup.sh`. Moving to a plan made in another resource group means recreating the web app:
  read the `mcp-platform` README first.

## Non-negotiable rules

1. **Read-only.** Every tool registers with `READ_ONLY` (`src/tools/result.ts`) and only sends
   GETs to TMDb v3 and the EPG. No TMDb account, session, rating, list or auth tools, ever. The
   only non-GET TMDb calls are the v4 sign-in approval (`src/oauth/`).
2. **`TMDB_ACCESS_TOKEN` is never logged or shown.** It reaches TMDb only as a bearer header from
   `TmdbApi` (`src/tmdb/api.ts`). Never in a log line, error message, tool result or test
   snapshot. TMDb's own error text is never passed through. Log paths, never query strings (they
   hold the user's search text). `no-console` is a lint error. Tool tests assert
   `expectNoSecrets()` (`test/tools/harness.ts`).
3. **Fixed upstreams over HTTPS.** `src/tmdb/urls.ts` bases, `redirect: 'error'`, every URL
   checked to stay under its base, ids validated with `id()` before they go into a path, user text
   only in query parameters.
4. **Lean outputs.** Never return raw TMDb or EPG JSON. Titles use `titleSummary()` (id, type,
   title, year, overview cut to 200 chars, rating, `posterPath`, `backdropPath`, a w342
   `posterUrl`, TMDb URL); people carry `profilePath` and a w185 `profileUrl`. Image fields are
   null when TMDb has none (the one exception to "omit, never null"), and a result with them
   carries one `images` block (`imagesBlock()`: base URL and sizes from TMDb's /configuration,
   `src/tools/images.ts`). Airings use the `Airing` shape (`src/epg/types.ts`), plus the image
   fields of their TMDb match. A page of results stays under 10 KB as compact JSON:
   `jsonResult()` shortens overviews, descriptions and the bio when one would pass it
   (`fitToBudget()`, `src/tools/result.ts`), and never drops a row or an image field. Default
   page sizes are set to fit: 15 airings in whats_on and channel_schedule, 12 in find_on_tv.
5. **JustWatch attribution.** Any result with watch-provider data carries
   `attribution: JUSTWATCH_ATTRIBUTION` (`src/tmdb/urls.ts`). TMDb's terms require it.
6. **EPG gotchas.** `channelNumber` is an opaque string (radio `"0101"` is not TV `"101"`); use
   `type` to split TV from radio. Regions are `(bouquet, subBouquet)` pairs. Optional fields are
   omitted, never null. Times are epoch seconds UTC; show them with `londonIso()` (`src/time.ts`).
   Sync per the popcorn-epg README: manifest, hash compare, fetch only changed days, ETags.
7. **Live TV failing never breaks streaming.** If the EPG is unreachable, streaming tools still
   answer and say live TV data is unavailable (`EpgError('unavailable')`).
8. **Tests make no live calls.** `test/fakeTmdb.ts` and the EPG fake answer from recorded
   fixtures in `test/fixtures/`. The opt-in smoke test (`npm run smoke`) is the only thing that
   calls the real APIs.

## Layout

```
src/index.ts          entry: loadConfig, logger, listen, graceful shutdown
src/config.ts         env vars, validated with zod (PUBLIC_URL, OAUTH_TOKEN_KEY, TMDB_ACCESS_TOKEN,
                      ALLOWED_USERS required; DEFAULT_* for region, language, TV region)
src/http/app.ts       Express: /healthz, POST /mcp, request log, wiring (EpgStore, allow list)
src/auth/             middleware.ts (bearer only), session.ts (TvSession), allowList.ts, limiters
src/oauth/            stateless OAuth server: endpoints.ts (metadata, /register, /authorize, /token),
                      router.ts (TMDb v4 user approval gates sign-in, tmdbAuth.ts), provider.ts
src/audit/            one audit line per tool call
src/tmdb/             api.ts (TmdbApi: GET, one 429 retry), errors.ts, urls.ts (bases, attribution)
src/epg/              types.ts (Airing, EpgSource, EpgError: the contract the tools use)
                      store.ts (manifest sync, ETags), upstream.ts (raw shapes), slim.ts (lean
                      Programme, film-match guard), view.ts (regions, channels, schedules, split
                      films joined, regional dedupe), clock.ts (parseWhen/parseDay: "tomorrow
                      9pm"), genres.ts, freeToAir.ts (FREE_TO_AIR_CHANNELS)
src/cache.ts          TtlCache: shared in-memory cache of TMDb answers, lifetimes per CacheKind
src/time.ts           Europe/London formatting
src/mcp/              context.ts (ToolContext), server.ts (instructions; rate limits + audit wrapper)
src/tools/            index.ts (module order = README order), result.ts, shared.ts (inputs, cached(),
                      titleSummary()), resolve.ts (provider/genre names -> ids, aliases),
                      myServices.ts (MY_SERVICES, my_services filter), one module per area
scripts/smoke.ts      opt-in live smoke run of every tool
test/                 mirrors src; test/tools/harness.ts connects an MCP client in memory
docs/                 architecture.md (how it fits together), data.md (TMDb and EPG quirks),
                      deploy.md (Azure)
.claude/skills/       add-mcp-tool, tv-smoke-test, triage-test-report, refresh-curated-lists
```

## How tools are built

- Register in `register(server, context)` with a snake_case name, `title`, a description that
  says when to use it with short example questions (and which sibling tool to use instead), a
  `z.object()` `inputSchema` (`.describe()` every field, bound sizes) and `READ_ONLY`. List the module
  in `src/tools/index.ts`; keep the README table in the same order (`test/readme.test.ts`).
- Wrap the body in `runTool(context, name, async () => ...)` and return `jsonResult(data,
details)`; `details` are audit facts (counts, `tmdbCalls`). Never queries or ids in audit.
- Fetch TMDb through `cached(context, kind, key, load)` with `context.tmdb.get(path, query)` and
  `parse(schema, body)`. The key holds every input that changes the answer (language, region).
- Accept names as well as ids for providers, genres and channels; an unknown name is an
  `invalid` error listing the closest matches.
- Tests come first: `connect()` from `test/tools/harness.ts`, fixtures shaped like real answers,
  assert the result shape, the TMDb calls made (`tmdb.state.requests`), a repeat served from
  cache, the error paths, and `expectNoSecrets`.

## Style

- Prettier (single quotes, 100 cols) and typescript-eslint `recommendedTypeChecked`. Use
  `import type` for type-only imports and `.js` extensions on relative imports (NodeNext).
- `strict` + `noUncheckedIndexedAccess`: handle `undefined` from indexing instead of using `!`.
- Private class state uses `#fields`. Short doc comments explain why, not what.
- TypeScript is pinned to `~6.0` because typescript-eslint doesn't support 7 yet. Don't bump it.
- Public repo: no personal data. Use placeholders such as `mcp.example.com`.

## Where a fix belongs

The EPG is published by a separate project, `adamayoung/popcorn-epg`. Fix in tv-mcp what is
about presenting or querying data (dedupe, joining split films, name matching, filters, time
parsing). Fix in popcorn-epg what is wrong in the data itself: TMDb matches (a generic title
matched to a film), titles Sky cut short and continued in the description, odd season/episode
numbers, a stale manifest. tv-mcp may add a defensive guard (see `slim.ts`), but say in the PR
that the root cause is upstream. The `triage-test-report` skill walks through this.

## Curated lists

`MY_SERVICES` (`src/tools/myServices.ts`, TMDb GB provider ids), `FREE_TO_AIR_CHANNELS`
(`src/epg/freeToAir.ts`) and `PROVIDER_ALIASES` (`src/tools/resolve.ts`) are hand-kept. TMDb
renames and re-ids providers (All 4 became "Channel 4" 103, My5 became "5" 333), so check ids
against a live `list_providers` answer, never from memory. Use the `refresh-curated-lists` skill.

## Workflow

- Work on a branch, open a PR against `main`, and squash-merge (the repo allows squash only) once
  CI is green. `npm run check` before every push.
- Write the failing test first for every fix, including bugs from a test report.
- Keep the README tools table, `scripts/smoke.ts` `CASES` and the tool registration order in
  step; `test/readme.test.ts` and the smoke run check them.
- No live TMDb token exists in cloud sessions: TMDb fixtures come from the TMDb Swift package
  (`adamayoung/TMDb`, `Tests/TMDbTests/Resources/json`) or the OpenAPI spec's examples, trimmed.
